//! Fixed elapsed-time timers. Calendar alarms use local wall-clock rules instead.

use chrono::{DateTime, Duration, Local};

use super::{Alarm, AlarmKind, PausedState};

/// A countdown must move forwards and fit both the duration and date ranges.
pub(super) fn deadline(start: DateTime<Local>, seconds: u64) -> Option<DateTime<Local>> {
    if seconds == 0 {
        return None;
    }
    let delay = Duration::try_seconds(i64::try_from(seconds).ok()?)?;
    start.checked_add_signed(delay)
}

/// Both the first alert and its successor must be schedulable.
pub(super) fn first_target(
    start: DateTime<Local>,
    delay: u64,
    interval_secs: u64,
) -> Option<DateTime<Local>> {
    let first = deadline(start, delay)?;
    deadline(first, interval_secs)?;
    Some(first)
}

/// Return the first scheduled instant strictly after `now`, in constant time.
/// Count whole periods from the original target to preserve fractional seconds.
pub(super) fn next_target(
    anchor: DateTime<Local>,
    interval_secs: u64,
    now: DateTime<Local>,
) -> Option<DateTime<Local>> {
    let elapsed = (now - anchor).num_seconds().max(0) as u64;
    let periods = elapsed.checked_div(interval_secs)?.checked_add(1)?;
    let next = deadline(anchor, periods.checked_mul(interval_secs)?)?;
    if anchor > now {
        Some(anchor)
    } else {
        (next > now).then_some(next)
    }
}

impl Alarm {
    /// Check saved timers before applying any recovery snapshot. A malformed
    /// entry stays editable without preventing other reminders from loading.
    pub(super) fn validate_interval(&mut self, now: DateTime<Local>) -> bool {
        let AlarmKind::RepeatingInterval {
            interval_secs,
            next_target,
        } = self.kind
        else {
            return true;
        };
        let valid = match self.paused {
            Some(PausedState::Countdown { remaining_secs }) => {
                first_target(now, remaining_secs.max(1) as u64, interval_secs).is_some()
            }
            _ => deadline(next_target, interval_secs).is_some(),
        };
        if !valid {
            self.suppress_interval();
        }
        valid
    }

    // Ordinary interval pauses use Countdown. Suppressed keeps the existing
    // file format and requires an edit before the timer can run again.
    pub(super) fn suppress_interval(&mut self) {
        self.paused = Some(PausedState::Suppressed);
        self.restart_snapshot = None;
    }

    pub(super) fn restore_interval(&mut self, resumed_at: DateTime<Local>, delay: u64) {
        let AlarmKind::RepeatingInterval {
            interval_secs,
            next_target: target,
        } = &mut self.kind
        else {
            return;
        };
        if let Some(next) = first_target(resumed_at, delay, *interval_secs) {
            *target = next;
        } else {
            self.suppress_interval();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::alarm::{AlarmForm, AlertAction, RestartSnapshot, TimerRepeatMode};

    fn anchor() -> DateTime<Local> {
        DateTime::from_timestamp(1_700_000_000, 750_000_000)
            .unwrap()
            .with_timezone(&Local)
    }

    #[test]
    fn interval_stays_on_phase_at_and_between_boundaries() {
        let first = anchor();
        for (elapsed_ms, expected_secs) in [
            (-1, 0),
            (0, 10),
            (1, 10),
            (9_999, 10),
            (10_000, 20),
            (10_001, 20),
            (35_500, 40),
        ] {
            let now = first + Duration::milliseconds(elapsed_ms);
            assert_eq!(
                next_target(first, 10, now),
                Some(first + Duration::seconds(expected_secs)),
                "elapsed {elapsed_ms} ms"
            );
        }
    }

    #[test]
    fn invalid_intervals_and_dates_fail_without_changing_the_target() {
        let first = anchor();
        for interval_secs in [0, 20_000_000_000_000, i64::MAX as u64, u64::MAX] {
            let mut kind = AlarmKind::RepeatingInterval {
                interval_secs,
                next_target: first,
            };
            assert!(!kind.advance_after(first));
            assert_eq!(kind.target(), first);
        }
    }

    #[test]
    fn repeating_timer_form_rejects_zero_and_out_of_range_minutes() {
        let mut form = AlarmForm {
            timer_repeat: TimerRepeatMode::Repeating,
            ..AlarmForm::default()
        };
        for minutes in ["", "0", "-1", "1000000000000", "18446744073709551615"] {
            form.timer_cadence_minutes = minutes.into();
            assert!(!form.can_submit());
            assert!(form.timer_kind().is_none());
        }
        form.timer_cadence_minutes = " 5 ".into();
        assert!(form.can_submit());
        assert!(matches!(
            form.timer_kind(),
            Some(AlarmKind::RepeatingInterval {
                interval_secs: 300,
                ..
            })
        ));
    }

    #[test]
    fn unusable_restart_countdown_requires_an_edit() {
        let mut timer = Alarm::new(
            "Stretch",
            AlarmKind::RepeatingInterval {
                interval_secs: 60,
                next_target: anchor(),
            },
            AlertAction::Both,
        );
        timer.restart_snapshot = Some(RestartSnapshot::Countdown {
            remaining_secs: i64::MAX,
        });
        assert!(timer.restore_from_restart_snapshot(anchor()));
        assert!(timer.is_paused());
        assert!(!timer.can_resume());
        assert!(!timer.should_fire_at(anchor()));
        assert!(timer.restart_snapshot.is_none());
    }
}
