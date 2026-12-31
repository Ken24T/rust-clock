//! Iced chooses its renderer before opening the first window.

use serde::{Deserialize, Serialize};
use std::env;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RendererPreference {
    Wgpu,
    #[serde(alias = "tiny_skia")]
    TinySkia,
    // An unfamiliar renderer name should not discard the rest of the profile.
    #[default]
    #[serde(other)]
    Automatic,
}

impl RendererPreference {
    pub const CHOICES: [(Self, &'static str); 3] = [
        (Self::Automatic, "Automatic"),
        (Self::Wgpu, "WGPU"),
        (Self::TinySkia, "Tiny Skia"),
    ];

    /// Iced tries comma-separated backends in order. Keep a fallback so the
    /// user can still open Settings if the preferred renderer is unavailable.
    fn backends(self) -> Option<&'static str> {
        match self {
            Self::Automatic => None,
            Self::Wgpu => Some("wgpu,tiny-skia"),
            Self::TinySkia => Some("tiny-skia,wgpu"),
        }
    }
}

/// Iced's dual renderer uses WGPU as primary and Tiny Skia as secondary.
/// Check the renderer in use because launch preferences can fall back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActiveRenderer {
    Wgpu,
    TinySkia,
}

impl From<&iced::Renderer> for ActiveRenderer {
    fn from(renderer: &iced::Renderer) -> Self {
        match renderer {
            iced::Renderer::Primary(_) => Self::Wgpu,
            iced::Renderer::Secondary(_) => Self::TinySkia,
        }
    }
}

/// Remember the launch choice separately from edits for the next launch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RendererStartup {
    Settings(RendererPreference),
    Environment,
}

impl RendererStartup {
    /// Call once from main, before Iced, the tray or any worker threads start.
    pub fn configure(preference: RendererPreference) -> Self {
        if env::var_os("ICED_BACKEND").is_some_and(|value| !value.is_empty()) {
            return Self::Environment;
        }
        if let Some(backends) = preference.backends() {
            env::set_var("ICED_BACKEND", backends);
        }
        Self::Settings(preference)
    }

    pub fn label(
        self,
        selected: RendererPreference,
        active: Option<ActiveRenderer>,
    ) -> &'static str {
        match self {
            Self::Environment => match active {
                Some(ActiveRenderer::Wgpu) => "Renderer · WGPU (ICED_BACKEND)",
                Some(ActiveRenderer::TinySkia) => "Renderer · Tiny Skia (ICED_BACKEND)",
                None => "Renderer · ICED_BACKEND override",
            },
            Self::Settings(original) if original != selected => "Renderer · restart to apply",
            Self::Settings(_) => match active {
                Some(ActiveRenderer::Wgpu) => "Renderer · using WGPU",
                Some(ActiveRenderer::TinySkia) => "Renderer · using Tiny Skia",
                None => "Renderer",
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{ActiveRenderer, RendererPreference::*, RendererStartup};
    use crate::config::AppConfig;

    #[test]
    fn old_and_unknown_renderer_settings_keep_the_rest_of_the_profile() {
        for source in ["", "renderer = 'future-backend'"] {
            let config: AppConfig = toml::from_str(&format!("size = 180\n{source}")).unwrap();
            assert_eq!(config.size, 180);
            assert_eq!(config.renderer, Automatic);
        }
        assert_eq!(AppConfig::default().renderer, Automatic);
    }

    #[test]
    fn renderer_preferences_round_trip_and_set_backend_order() {
        for (choice, name, backends) in [
            (Automatic, "automatic", None),
            (Wgpu, "wgpu", Some("wgpu,tiny-skia")),
            (TinySkia, "tiny-skia", Some("tiny-skia,wgpu")),
        ] {
            let config: AppConfig = toml::from_str(&format!("renderer = '{name}'")).unwrap();
            assert_eq!(config.renderer, choice);
            assert_eq!(choice.backends(), backends);
            let saved = toml::to_string(&config).unwrap();
            assert!(saved.contains(&format!("renderer = \"{name}\"")));
            assert_eq!(
                toml::from_str::<AppConfig>(&saved).unwrap().renderer,
                choice
            );
        }
    }

    #[test]
    fn restart_notice_tracks_pending_changes_and_environment_overrides() {
        let launch = RendererStartup::Settings(TinySkia);
        let active = Some(ActiveRenderer::TinySkia);
        assert!(launch.label(Wgpu, active).contains("restart"));
        assert!(launch.label(Automatic, active).contains("restart"));
        assert_eq!(launch.label(TinySkia, active), "Renderer · using Tiny Skia");
        assert!(RendererStartup::Environment
            .label(Wgpu, active)
            .contains("ICED_BACKEND"));
    }

    #[test]
    fn label_reports_actual_renderer_after_automatic_selection_or_fallback() {
        for saved in [Automatic, Wgpu] {
            let launch = RendererStartup::Settings(saved);
            assert_eq!(
                launch.label(saved, Some(ActiveRenderer::TinySkia)),
                "Renderer · using Tiny Skia"
            );
        }
    }
}
