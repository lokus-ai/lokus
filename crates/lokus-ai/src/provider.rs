//! @part-of ai
//! The wire formats: Anthropic's Messages API for Claude, the OpenAI Responses API for OpenAI
//! itself, and the OpenAI chat-completions format for everything else. Conversations are kept in the
//! Anthropic shape (a list of messages whose content is a list of blocks) and
//! translated on the way out for the other format.

use std::time::Duration;

use futures_util::StreamExt;
pub use reqwest::Client;
use reqwest::{RequestBuilder, Response, StatusCode};
use serde_json::{json, Map, Value};

use crate::config::{Config, Provider};
use crate::error::{AiError, Result};
use crate::tools::Tool;

const ANTHROPIC_VERSION: &str = "2026-10-21";
const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";
/// Models that can hand a declined request to another model on the server.
const FALLBACK_MODELS: &[&str] = &[
    "claude-fable-5-2",
    "claude-fable-5-1",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-sonnet-5-5",
];
const MAX_TOKENS: u32 = 32_000;
const ATTEMPTS: u32 = 3;
/// "Too many requests" is waited out for about a minute in all, since several helpers asking
/// at once is when it happens. Anything else that fails gives up after `ATTEMPTS`.
const CROWDED_ATTEMPTS: u32 = 7;
/// How long a reply may go without sending anything before it is given up on.
const QUIET: Duration = Duration::from_secs(120);
/// A reply the provider began and then failed as overloaded. `turn` asks again for these;
/// a request refused up front has already had its tries in `send`.
const OVERLOADED: &str = "overloaded mid-reply";

fn overloaded() -> AiError {
    AiError::Provider(OVERLOADED.into())
}

/// One reply from the model.
pub struct Turn {
    /// Content blocks, exactly as they must be sent back next time.
    pub content: Vec<Value>,
    /// `end_turn`, `tool_use`, `max_tokens`, `refusal`, …
    pub stop: String,
    /// Ids of tool calls whose arguments did not arrive as valid JSON.
    pub invalid: Vec<String>,
    /// Tokens read and written, when the provider says. Zero when it does not.
    pub tokens: (u64, u64),
}

fn network(config: &Config) -> impl Fn(reqwest::Error) -> AiError + '_ {
    |_| AiError::Network(config.url().to_string())
}

async fn refusal(response: Response) -> AiError {
    let status = response.status();
    let body: Value = response.json().await.unwrap_or_default();
    if let Some(friendly) = body["error"]["code"].as_str().and_then(plan_error) {
        return AiError::Provider(friendly.to_string());
    }
    let message = body["error"]["message"]
        .as_str()
        .or_else(|| body["detail"].as_str())
        .map(str::to_string)
        .unwrap_or_else(|| format!("the provider answered {status}"));
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => AiError::BadKey,
        StatusCode::TOO_MANY_REQUESTS => AiError::Busy,
        s if s.is_server_error() => AiError::Busy,
        StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => AiError::NotThere(message),
        _ => AiError::Provider(message),
    }
}

/// Send a request, trying again a couple of times when the provider is busy
/// or unreachable. Nothing has streamed yet at this point, so a retry is safe.
async fn send(config: &Config, build: impl Fn() -> RequestBuilder) -> Result<Response> {
    let mut last = AiError::Busy;
    let mut failed = 0;
    for attempt in 0..CROWDED_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(
                (600 * u64::from(attempt) * u64::from(attempt)).min(15_000),
            ))
            .await;
        }
        let crowded = match build().send().await {
            Ok(response) if response.status().is_success() => return Ok(response),
            Ok(response) => {
                let crowded = response.status() == StatusCode::TOO_MANY_REQUESTS;
                match refusal(response).await {
                    AiError::Busy => last = AiError::Busy,
                    other => return Err(other),
                }
                crowded
            }
            Err(e) => {
                last = network(config)(e);
                false
            }
        };
        // Counted apart from the crowded answers, so a failure after those still has its tries.
        failed += u32::from(!crowded);
        if failed >= ATTEMPTS {
            break;
        }
    }
    Err(last)
}

/// Read a server-sent-event stream, handing each event's data to `on`.
async fn events(
    response: Response,
    config: &Config,
    mut on: impl FnMut(&str) -> Result<()>,
) -> Result<()> {
    let mut stream = response.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();
    loop {
        // A reply that stops arriving must end, not leave the app showing "working" for ever.
        let chunk = match tokio::time::timeout(QUIET, stream.next()).await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(_) => {
                return Err(AiError::Provider(format!(
                    "The model stopped answering part-way (nothing for {} seconds). What it had done so far is kept; say \"keep going\" to carry on.",
                    QUIET.as_secs()
                )))
            }
        };
        buffer.extend_from_slice(&chunk.map_err(network(config))?);
        loop {
            let end = buffer
                .windows(2)
                .position(|w| w == b"\n\n")
                .map(|at| (at, 2))
                .into_iter()
                .chain(
                    buffer
                        .windows(4)
                        .position(|w| w == b"\r\n\r\n")
                        .map(|at| (at, 4)),
                )
                .min();
            let Some((at, gap)) = end else { break };
            let event: Vec<u8> = buffer.drain(..at + gap).collect();
            let data: Vec<&str> = std::str::from_utf8(&event[..at])
                .unwrap_or_default()
                .lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .map(str::trim_start)
                .collect();
            if !data.is_empty() {
                on(&data.join("\n"))?;
            }
        }
    }
    Ok(())
}

fn add_text(block: &mut Value, key: &str, more: &str) {
    let joined = format!("{}{more}", block[key].as_str().unwrap_or_default());
    block[key] = Value::String(joined);
}

/// Tool arguments arrive as JSON text in pieces; they are only trusted once
/// they parse as an object.
fn arguments(raw: &str) -> Option<Value> {
    if raw.trim().is_empty() {
        return Some(json!({}));
    }
    serde_json::from_str::<Value>(raw)
        .ok()
        .filter(Value::is_object)
}

async fn anthropic(
    http: &Client,
    config: &Config,
    key: &str,
    system: &str,
    tools: &[Tool],
    messages: &[Value],
    on_text: &mut (dyn FnMut(&str) + Send),
) -> Result<Turn> {
    let model = config.model()?;
    let mut body = json!({
        "model": model,
        "max_tokens": MAX_TOKENS,
        "stream": true,
        // The system prompt and tool list never change mid-conversation, so
        // everything before the newest message is read from the cache.
        "cache_control": { "type": "ephemeral" },
        "system": [{ "type": "text", "text": system }],
        "messages": messages,
    });
    if !tools.is_empty() {
        body["tools"] = tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "input_schema": t.schema,
                    "eager_input_streaming": true,
                })
            })
            .collect();
    }
    let fallback = FALLBACK_MODELS.contains(&model);
    if fallback {
        // If the model declines a request, the provider retries it on another one.
        body["fallbacks"] = json!("default");
    }
    let response = send(config, || {
        let request = http
            .post(format!("{}/v1/messages", config.url()))
            .header("x-api-key", key)
            .header("anthropic-version", ANTHROPIC_VERSION)
            .json(&body);
        if fallback {
            request.header("anthropic-beta", FALLBACK_BETA)
        } else {
            request
        }
    })
    .await?;

    let mut blocks: Vec<Value> = Vec::new();
    let mut partial: Vec<String> = Vec::new();
    let mut invalid = Vec::new();
    let mut stop = String::from("end_turn");
    let mut tokens = (0u64, 0u64);
    events(response, config, |data| {
        let Ok(event) = serde_json::from_str::<Value>(data) else {
            return Ok(());
        };
        let index = event["index"].as_u64().unwrap_or(0) as usize;
        match event["type"].as_str().unwrap_or_default() {
            "content_block_start" => {
                while blocks.len() <= index {
                    blocks.push(Value::Null);
                    partial.push(String::new());
                }
                blocks[index] = event["content_block"].clone();
            }
            "content_block_delta" if index < blocks.len() => {
                let delta = &event["delta"];
                match delta["type"].as_str().unwrap_or_default() {
                    "text_delta" => {
                        let text = delta["text"].as_str().unwrap_or_default();
                        add_text(&mut blocks[index], "text", text);
                        on_text(text);
                    }
                    "input_json_delta" => {
                        partial[index].push_str(delta["partial_json"].as_str().unwrap_or_default())
                    }
                    "thinking_delta" => add_text(
                        &mut blocks[index],
                        "thinking",
                        delta["thinking"].as_str().unwrap_or_default(),
                    ),
                    "signature_delta" => blocks[index]["signature"] = delta["signature"].clone(),
                    _ => {}
                }
            }
            "content_block_stop" if index < blocks.len() && blocks[index]["type"] == "tool_use" => {
                match arguments(&partial[index]) {
                    Some(input) => blocks[index]["input"] = input,
                    None => {
                        blocks[index]["input"] = json!({});
                        invalid.push(blocks[index]["id"].as_str().unwrap_or_default().to_string());
                    }
                }
            }
            "message_start" => {
                let usage = &event["message"]["usage"];
                tokens.0 = [
                    "input_tokens",
                    "cache_read_input_tokens",
                    "cache_creation_input_tokens",
                ]
                .iter()
                .filter_map(|k| usage[*k].as_u64())
                .sum();
            }
            "message_delta" => {
                if let Some(reason) = event["delta"]["stop_reason"].as_str() {
                    stop = reason.to_string();
                }
                if let Some(written) = event["usage"]["output_tokens"].as_u64() {
                    tokens.1 = written;
                }
            }
            "error" => {
                let message = event["error"]["message"]
                    .as_str()
                    .unwrap_or("the provider failed");
                return Err(if event["error"]["type"] == "overloaded_error" {
                    overloaded()
                } else {
                    AiError::Provider(message.to_string())
                });
            }
            _ => {}
        }
        Ok(())
    })
    .await?;
    blocks.retain(|b| !b.is_null());
    Ok(Turn {
        content: blocks,
        stop,
        invalid,
        tokens,
    })
}

/// Our message list in the chat-completions shape.
fn to_openai(system: &str, messages: &[Value]) -> Vec<Value> {
    let mut out = vec![json!({ "role": "system", "content": system })];
    for message in messages {
        let role = message["role"].as_str().unwrap_or("user");
        let blocks: Vec<Value> = match &message["content"] {
            Value::String(text) => vec![json!({ "type": "text", "text": text })],
            Value::Array(blocks) => blocks.clone(),
            _ => Vec::new(),
        };
        let text: Vec<&str> = blocks
            .iter()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str())
            .collect();
        if role == "assistant" {
            let calls: Vec<Value> = blocks
                .iter()
                .filter(|b| b["type"] == "tool_use")
                .map(|b| {
                    json!({
                        "id": b["id"],
                        "type": "function",
                        "function": { "name": b["name"], "arguments": b["input"].to_string() },
                    })
                })
                .collect();
            let mut entry = Map::new();
            entry.insert("role".into(), json!("assistant"));
            entry.insert("content".into(), json!(text.join("")));
            if !calls.is_empty() {
                entry.insert("tool_calls".into(), Value::Array(calls));
            }
            out.push(Value::Object(entry));
            continue;
        }
        for block in blocks.iter().filter(|b| b["type"] == "tool_result") {
            let content = match &block["content"] {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            out.push(
                json!({ "role": "tool", "tool_call_id": block["tool_use_id"], "content": content }),
            );
        }
        // A picture goes as a picture: the message becomes parts, the words first.
        let pictures: Vec<Value> = blocks
            .iter()
            .filter_map(data_url)
            .map(|url| json!({ "type": "image_url", "image_url": { "url": url } }))
            .collect();
        if !pictures.is_empty() {
            let mut parts = vec![json!({ "type": "text", "text": text.join("\n") })];
            parts.extend(pictures);
            out.push(json!({ "role": "user", "content": parts }));
        } else if !text.is_empty() {
            out.push(json!({ "role": "user", "content": text.join("\n") }));
        }
    }
    out
}

/// An attached picture as the address-with-the-bytes-in-it that OpenAI's APIs take.
fn data_url(block: &Value) -> Option<String> {
    if block["type"] != "image" {
        return None;
    }
    Some(format!(
        "data:{};base64,{}",
        block["source"]["media_type"].as_str()?,
        block["source"]["data"].as_str()?
    ))
}

async fn openai(
    http: &Client,
    config: &Config,
    key: &str,
    system: &str,
    tools: &[Tool],
    messages: &[Value],
    on_text: &mut (dyn FnMut(&str) + Send),
) -> Result<Turn> {
    let mut body = json!({
        "model": config.model()?,
        "stream": true,
        "messages": to_openai(system, messages),
    });
    if !tools.is_empty() {
        body["tools"] = tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "function": { "name": t.name, "description": t.description, "parameters": t.schema },
                })
            })
            .collect();
    }
    let response = send(config, || {
        http.post(format!("{}/chat/completions", config.url()))
            .bearer_auth(key)
            .json(&body)
    })
    .await?;

    let mut text = String::new();
    // (id, name, arguments so far), by the index the provider gives each call.
    let mut calls: Vec<(String, String, String)> = Vec::new();
    let mut stop = String::from("end_turn");
    let mut tokens = (0u64, 0u64);
    events(response, config, |data| {
        let Ok(event) = serde_json::from_str::<Value>(data) else {
            return Ok(());
        };
        if let Some(message) = event["error"]["message"].as_str() {
            return Err(AiError::Provider(message.to_string()));
        }
        if event["usage"].is_object() {
            tokens = (
                event["usage"]["prompt_tokens"].as_u64().unwrap_or(0),
                event["usage"]["completion_tokens"].as_u64().unwrap_or(0),
            );
        }
        let choice = &event["choices"][0];
        if let Some(piece) = choice["delta"]["content"].as_str() {
            text.push_str(piece);
            on_text(piece);
        }
        for call in choice["delta"]["tool_calls"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let index = call["index"].as_u64().unwrap_or(0) as usize;
            while calls.len() <= index {
                calls.push(Default::default());
            }
            let entry = &mut calls[index];
            if let Some(id) = call["id"].as_str() {
                entry.0 = id.to_string();
            }
            if let Some(name) = call["function"]["name"].as_str() {
                entry.1.push_str(name);
            }
            if let Some(more) = call["function"]["arguments"].as_str() {
                entry.2.push_str(more);
            }
        }
        match choice["finish_reason"].as_str() {
            Some("tool_calls") => stop = "tool_use".into(),
            Some("length") => stop = "max_tokens".into(),
            Some("content_filter") => stop = "refusal".into(),
            _ => {}
        }
        Ok(())
    })
    .await?;

    let mut content = Vec::new();
    let mut invalid = Vec::new();
    if !text.is_empty() {
        content.push(json!({ "type": "text", "text": text }));
    }
    for (id, name, raw) in calls {
        let input = arguments(&raw).unwrap_or_else(|| {
            invalid.push(id.clone());
            json!({})
        });
        content.push(json!({ "type": "tool_use", "id": id, "name": name, "input": input }));
    }
    if content.iter().any(|b| b["type"] == "tool_use") && stop == "end_turn" {
        stop = "tool_use".into();
    }
    Ok(Turn {
        content,
        stop,
        invalid,
        tokens,
    })
}

/// What to tell the person when their ChatGPT plan cannot serve a request.
fn plan_error(code: &str) -> Option<&'static str> {
    Some(match code {
        "subscription_sharing_user_not_eligible" => {
            "This ChatGPT account cannot use its plan in other apps (it needs Plus or Pro)."
        }
        "subscription_sharing_usage_limit_exceeded" => {
            "Your ChatGPT plan's limit for this app is used up. See https://chatgpt.com/settings/usage"
        }
        "subscription_sharing_usage_unavailable" => {
            "ChatGPT plan usage is unavailable right now; try again in a moment."
        }
        "subscription_sharing_unsupported_capability" | "subscription_sharing_route_not_supported" => {
            "This model or feature is not available through a ChatGPT plan."
        }
        "subscription_sharing_invalid_user" => "Sign in with ChatGPT again in Settings.",
        _ => return None,
    })
}

/// Our message list as input items for the Responses API.
fn to_responses(messages: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for message in messages {
        let role = message["role"].as_str().unwrap_or("user");
        let blocks: Vec<Value> = match &message["content"] {
            Value::String(text) => vec![json!({ "type": "text", "text": text })],
            Value::Array(blocks) => blocks.clone(),
            _ => Vec::new(),
        };
        for block in &blocks {
            match block["type"].as_str().unwrap_or_default() {
                "text" => out.push(json!({ "role": role, "content": block["text"] })),
                "tool_use" => out.push(json!({
                    "type": "function_call",
                    "call_id": block["id"],
                    "name": block["name"],
                    "arguments": block["input"].to_string(),
                })),
                "tool_result" => {
                    let output = match &block["content"] {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    };
                    out.push(json!({ "type": "function_call_output", "call_id": block["tool_use_id"], "output": output }));
                }
                "image" => {
                    if let Some(url) = data_url(block) {
                        out.push(json!({ "role": "user", "content": [{ "type": "input_image", "image_url": url }] }));
                    }
                }
                _ => {}
            }
        }
    }
    out
}

/// The OpenAI Responses API: what a ChatGPT plan is served through, and what OpenAI's own
/// address is asked with a key.
async fn responses(
    http: &Client,
    config: &Config,
    key: &str,
    system: &str,
    tools: &[Tool],
    messages: &[Value],
    on_text: &mut (dyn FnMut(&str) + Send),
) -> Result<Turn> {
    let mut body = json!({
        "model": config.model()?,
        "instructions": system,
        "input": to_responses(messages),
        "stream": true,
        "store": false,
    });
    if !tools.is_empty() {
        body["tools"] = tools
            .iter()
            // Not strict: in strict mode every field of a tool must be filled in, so the model sent
            // an empty value for each optional one, and services such as Slack refuse an empty
            // channel id or cursor (2026-11-13).
            .map(|t| json!({ "type": "function", "name": t.name, "description": t.description, "parameters": t.schema, "strict": false }))
            .collect();
    }
    let response = send(config, || {
        http.post(format!("{}/responses", config.url()))
            .bearer_auth(key)
            .json(&body)
    })
    .await?;

    let mut content: Vec<Value> = Vec::new();
    let mut text = String::new();
    let mut invalid = Vec::new();
    let mut stop = String::new();
    let mut tokens = (0u64, 0u64);
    events(response, config, |data| {
        let Ok(event) = serde_json::from_str::<Value>(data) else {
            return Ok(());
        };
        match event["type"].as_str().unwrap_or_default() {
            "response.output_text.delta" => {
                let piece = event["delta"].as_str().unwrap_or_default();
                text.push_str(piece);
                on_text(piece);
            }
            "response.output_item.done" if event["item"]["type"] == "function_call" => {
                let item = &event["item"];
                let id = item["call_id"].as_str().unwrap_or_default().to_string();
                let input = arguments(item["arguments"].as_str().unwrap_or_default())
                    .unwrap_or_else(|| {
                        invalid.push(id.clone());
                        json!({})
                    });
                content.push(
                    json!({ "type": "tool_use", "id": id, "name": item["name"], "input": input }),
                );
            }
            "response.completed" => {
                stop = "end_turn".into();
                let usage = &event["response"]["usage"];
                tokens = (
                    usage["input_tokens"].as_u64().unwrap_or(0),
                    usage["output_tokens"].as_u64().unwrap_or(0),
                );
            }
            "response.incomplete" => stop = "max_tokens".into(),
            "response.failed" | "error" => {
                let error = if event["response"]["error"].is_object() {
                    &event["response"]["error"]
                } else if event["error"].is_object() {
                    &event["error"]
                } else {
                    // A bare `error` event carries its code and message itself.
                    &event
                };
                let code = error["code"].as_str().unwrap_or_default();
                if matches!(code, "server_is_overloaded" | "slow_down" | "server_error") {
                    return Err(overloaded());
                }
                let message = plan_error(code)
                    .or_else(|| error["message"].as_str())
                    .unwrap_or("the request failed");
                return Err(AiError::Provider(message.to_string()));
            }
            _ => {}
        }
        Ok(())
    })
    .await?;
    if stop.is_empty() {
        // The stream ended without saying it was complete.
        return Err(AiError::Network(config.url().to_string()));
    }
    if !text.is_empty() {
        content.insert(0, json!({ "type": "text", "text": text }));
    }
    if stop == "end_turn" && content.iter().any(|b| b["type"] == "tool_use") {
        stop = "tool_use".into();
    }
    Ok(Turn {
        content,
        stop,
        invalid,
        tokens,
    })
}

/// Whether this goes to OpenAI itself. With a key, its newer models refuse tools on
/// chat-completions and name the Responses API instead (2026-11-15); any other address is a
/// compatible service, and chat-completions is the format those speak.
fn at_openai(config: &Config) -> bool {
    config.provider == Provider::OpenAi
        && config
            .url()
            .eq_ignore_ascii_case(Provider::OpenAi.default_url())
}

/// Ask the model for its next turn, streaming text to `on_text` as it comes.
pub async fn turn(
    http: &Client,
    config: &Config,
    key: &str,
    system: &str,
    tools: &[Tool],
    messages: &[Value],
    on_text: &mut (dyn FnMut(&str) + Send),
) -> Result<Turn> {
    // The provider can accept a request and then say, inside the reply, that its servers are
    // overloaded. While nothing of the answer has been shown, asking again is safe.
    let mut said = false;
    let mut attempt = 0;
    loop {
        let mut hear = |piece: &str| {
            said = true;
            on_text(piece)
        };
        let turn = match config.provider {
            Provider::Anthropic => {
                anthropic(http, config, key, system, tools, messages, &mut hear).await
            }
            Provider::OpenAi if !at_openai(config) => {
                openai(http, config, key, system, tools, messages, &mut hear).await
            }
            _ => responses(http, config, key, system, tools, messages, &mut hear).await,
        };
        attempt += 1;
        if !matches!(&turn, Err(AiError::Provider(m)) if m == OVERLOADED) {
            return turn;
        }
        if said || attempt >= ATTEMPTS {
            return Err(AiError::Busy);
        }
        tokio::time::sleep(Duration::from_secs(2 * u64::from(attempt * attempt))).await;
    }
}

/// Names that mark a model for speech, pictures, search indexes or the pre-chat era.
const NOT_CHAT: &[&str] = &[
    "embed",
    "tts",
    "whisper",
    "dall-e",
    "image",
    "moderation",
    "audio",
    "realtime",
    "transcribe",
    "babbage",
    "davinci",
    "sora",
];

/// The models the key can use, newest first where the provider says so.
pub async fn models(http: &Client, config: &Config, key: &str) -> Result<Vec<String>> {
    let response = send(config, || match config.provider {
        Provider::Anthropic => http
            .get(format!("{}/v1/models?limit=100", config.url()))
            .header("x-api-key", key)
            .header("anthropic-version", ANTHROPIC_VERSION),
        Provider::OpenAi | Provider::ChatGpt => http
            .get(format!("{}/models", config.url()))
            .bearer_auth(key),
    })
    .await?;
    let body: Value = response.json().await.map_err(network(config))?;
    Ok(model_ids(&body, config.provider, at_openai(config)))
}

/// The usable model names in a provider's answer. A key's models come as `data[].id`; a ChatGPT
/// plan's come as `models[].slug`, already in the order ChatGPT recommends them.
fn model_ids(body: &Value, provider: Provider, openai_itself: bool) -> Vec<String> {
    let (list, name) = match body["models"].as_array() {
        Some(list) => (Some(list), "slug"),
        None => (body["data"].as_array(), "id"),
    };
    let mut models: Vec<(i64, String)> = list
        .into_iter()
        .flatten()
        .filter(|m| m["visibility"].is_null() || m["visibility"] == "list")
        .filter_map(|m| {
            Some((
                m["created"].as_i64().unwrap_or(0),
                m[name].as_str()?.to_string(),
            ))
        })
        .collect();
    match (provider, openai_itself) {
        // A key for OpenAI lists everything it can reach, in no order: the newest come first, and
        // what cannot hold a conversation is left out (its name can still be typed).
        (Provider::OpenAi, true) => {
            models.retain(|(_, id)| !NOT_CHAT.iter().any(|word| id.contains(word)));
            models.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        }
        (Provider::OpenAi, false) => models.sort_by(|a, b| a.1.cmp(&b.1)),
        _ => {}
    }
    models.into_iter().map(|(_, id)| id).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chatgpt_plan_lists_its_models_by_slug_and_hides_the_hidden_ones() {
        // The shape ChatGPT answered with on 2026-11-13; the first version read only `data[].id` and showed nothing.
        let body = json!({ "models": [
            { "slug": "gpt-6.1-sol", "display_name": "GPT-6.1-Sol", "visibility": "list", "priority": 1 },
            { "slug": "gpt-reserve", "display_name": "GPT-Reserve", "visibility": "hide", "priority": 5 },
            { "slug": "gpt-6-astra", "display_name": "GPT-6-Astra", "visibility": "list", "priority": 2 },
        ] });
        assert_eq!(
            model_ids(&body, Provider::ChatGpt, false),
            ["gpt-6.1-sol", "gpt-6-astra"]
        );
        // A key's list opened with babbage-002 and dall-e-2 (2026-11-15): newest first, chat only.
        let keyed = json!({ "data": [
            { "id": "babbage-002", "created": 1 },
            { "id": "gpt-old", "created": 2 },
            { "id": "text-embedding-3", "created": 9 },
            { "id": "gpt-new-mini", "created": 5 },
            { "id": "gpt-new", "created": 5 },
        ] });
        assert_eq!(
            model_ids(&keyed, Provider::OpenAi, true),
            ["gpt-new", "gpt-new-mini", "gpt-old"]
        );
        // Another service keeps every name, in alphabetical order: "image" in a name there says
        // nothing about what the model can do.
        let other =
            json!({ "data": [{ "id": "b", "created": 1 }, { "id": "a-image", "created": 2 }] });
        assert_eq!(model_ids(&other, Provider::OpenAi, false), ["a-image", "b"]);
    }

    #[test]
    fn a_key_for_openai_itself_is_asked_through_responses() {
        // 2026-11-15: gpt-6.1-sol with a key answered "Function tools with reasoning_effort are
        // not supported ... in /v1/chat/completions. To use function tools, use /v1/responses".
        let mut config = Config {
            provider: Provider::OpenAi,
            ..Config::default()
        };
        assert!(at_openai(&config));
        config.base_url = "https://API.OpenAI.com/v1/".into();
        assert!(at_openai(&config));
        config.base_url = "http://localhost:11434/v1".into();
        assert!(!at_openai(&config));
    }

    #[test]
    fn tool_arguments_must_be_a_json_object() {
        assert_eq!(arguments(""), Some(json!({})));
        assert_eq!(arguments("{\"a\":1}"), Some(json!({ "a": 1 })));
        assert_eq!(arguments("{\"a\":"), None);
        assert_eq!(arguments("[1]"), None);
    }

    #[test]
    fn a_tool_round_trip_translates_to_chat_completions() {
        let messages = vec![
            json!({ "role": "user", "content": "find it" }),
            json!({ "role": "assistant", "content": [
                { "type": "thinking", "thinking": "", "signature": "s" },
                { "type": "text", "text": "Looking." },
                { "type": "tool_use", "id": "c1", "name": "search_notes", "input": { "query": "x" } },
            ] }),
            json!({ "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "c1", "content": "[]" }] }),
        ];
        let out = to_openai("sys", &messages);
        assert_eq!(out.len(), 4);
        assert_eq!(
            out[2]["tool_calls"][0]["function"]["arguments"],
            "{\"query\":\"x\"}"
        );
        assert_eq!(
            out[3],
            json!({ "role": "tool", "tool_call_id": "c1", "content": "[]" })
        );
    }
}
