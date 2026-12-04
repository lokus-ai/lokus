//! @part-of ai
use serde_json::{json, Value};

pub type Result<T> = std::result::Result<T, AiError>;

#[derive(Debug, thiserror::Error)]
pub enum AiError {
    #[error("add an API key for {0} in Settings first")]
    NoKey(String),
    #[error("choose a model in the chat box first")]
    NoModel,
    #[error("the API key was refused")]
    BadKey,
    #[error("The model provider's servers are overloaded or rate-limiting (theirs, not Lokus). Lokus asked again a few times; try again in a moment.")]
    Busy,
    #[error("{0}")]
    Provider(String),
    /// The service has nothing at the address asked (404, 405): it does not offer that.
    #[error("{0}")]
    NotThere(String),
    #[error("could not reach {0}")]
    Network(String),
    #[error("this computer's keychain is locked or unavailable, so the key was not saved ({0})")]
    Keychain(String),
    #[error("tool server {server}: {message}")]
    Mcp { server: String, message: String },
    #[error("{0}")]
    SignIn(String),
    #[error("settings: {0}")]
    Config(String),
    /// What a window was showing is no longer what is saved: its change was not made.
    #[error("The assistant's settings were changed in another window, so this was not saved. Check them and choose again.")]
    Stale,
}

impl AiError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoKey(_) => "no_key",
            Self::NoModel => "no_model",
            Self::BadKey => "bad_key",
            Self::Busy => "busy",
            Self::Provider(_) | Self::NotThere(_) => "provider",
            Self::Network(_) => "network",
            Self::Keychain(_) => "keychain",
            Self::Mcp { .. } => "mcp",
            Self::SignIn(_) => "no_key",
            Self::Config(_) => "config",
            Self::Stale => "stale",
        }
    }

    /// The `{code, message}` shape every error takes on its way to the UI.
    pub fn body(&self) -> Value {
        json!({ "code": self.code(), "message": self.to_string() })
    }
}
