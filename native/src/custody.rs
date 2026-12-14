//! Caller claims on a Spec's worktree: who may use, submit, release or transfer it.
//!
//! A claim is bound to its worktree's generation and authenticated by a caller-generated
//! credential that is stored only as a hash. Ending a claim takes the credential plus a
//! settlement reference (release) or an acknowledged handoff to a successor (transfer). A lost
//! or unknown controller makes the claim visibly recovery-required; a dead PID, age or restart
//! never ends it (Decision #7750). Request IDs bind to their input, so a retried request returns
//! its first result and a different input under the same ID is refused.

use crate::controller::{self, Controller};
use crate::json::Json;
use crate::sha256;
use crate::support::{Fail, Outcome, now_ms, random_hex, valid_id};

pub const ACTIVE: &str = "active";
pub const RECOVERY_REQUIRED: &str = "recovery-required";
pub const RELEASED: &str = "released";
pub const TRANSFERRED: &str = "transferred";

fn reference(input: &Json, key: &str, required: bool) -> Outcome<Option<String>> {
    match input.get(key) {
        None | Some(Json::Null) if !required => Ok(None),
        Some(Json::Str(value))
            if !value.is_empty() && value.len() <= 200 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b":._/-#".contains(&b)) =>
        {
            Ok(Some(value.clone()))
        }
        _ => Err(Fail::new("CLAIM_REQUEST_INVALID", format!("{key} must be 1-200 characters of letters, digits and :._/-#"))),
    }
}

pub fn required(input: &Json, key: &str) -> Outcome<String> {
    reference(input, key, true).map(|v| v.unwrap_or_default())
}

pub fn optional(input: &Json, key: &str) -> Outcome<Option<String>> {
    reference(input, key, false)
}

pub fn credential_hash(input: &Json, key: &str) -> Outcome<String> {
    match input.get(key) {
        Some(Json::Str(value)) if (32..=512).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_graphic()) => {
            Ok(sha256::hex(value.as_bytes()))
        }
        _ => Err(Fail::new("CLAIM_REQUEST_INVALID", format!("{key} must be 32-512 printable characters"))),
    }
}

/// Reads `controller` (`{"pid": n}` or null) and records the process's identity now.
fn controller_identity(input: &Json) -> Outcome<Option<Controller>> {
    match input.get("controller") {
        None | Some(Json::Null) => Ok(None),
        Some(value) => {
            let pid = value.int("pid").ok_or_else(|| Fail::new("CLAIM_REQUEST_INVALID", "controller must be null or {\"pid\": n}"))?;
            controller::identify(pid)
                .map(Some)
                .ok_or_else(|| Fail::new("CLAIM_REQUEST_INVALID", format!("controller {pid} is not a running process")))
        }
    }
}

/// A new claim from acquisition input: `{ownerId, credential, controller, obligationRef?, role?}`.
pub fn new_claim(input: &Json, generation: &str, default_role: &str) -> Outcome<Json> {
    let owner = required(input, "ownerId")?;
    let hash = credential_hash(input, "credential")?;
    let controller = controller_identity(input)?;
    let obligation = optional(input, "obligationRef")?;
    let role = optional(input, "role")?.unwrap_or_else(|| default_role.to_string());
    Ok(Json::object()
        .with("claimId", format!("claim-{}", random_hex(12)?))
        .with("ownerId", owner)
        .with("role", role)
        .with("credentialHash", hash)
        .with("controller", controller.map(|c| c.to_json()))
        .with("obligationRef", obligation)
        .with("generation", generation)
        .with("state", ACTIVE)
        .with("acquiredAt", now_ms()))
}

/// The claim's state as judged now: a stored active claim whose controller is unknown or gone
/// is recovery-required.
pub fn effective(claim: &Json) -> (&'static str, Option<&'static str>) {
    match claim.str("state") {
        Some(RELEASED) => (RELEASED, None),
        Some(TRANSFERRED) => (TRANSFERRED, None),
        Some(ACTIVE) => match claim.get("controller").and_then(Controller::from_json) {
            None => (RECOVERY_REQUIRED, Some("controller-unknown")),
            Some(recorded) if !controller::alive(&recorded) => (RECOVERY_REQUIRED, Some("controller-lost")),
            Some(_) => (ACTIVE, None),
        },
        _ => (RECOVERY_REQUIRED, Some("claim-unreadable")),
    }
}

pub fn ended(claim: &Json) -> bool {
    matches!(claim.str("state"), Some(RELEASED | TRANSFERRED))
}

/// Public view of a claim: never the credential hash.
pub fn public(claim: &Json) -> Json {
    let (state, reason) = effective(claim);
    let mut out = Json::object()
        .with("claimId", claim.get("claimId").cloned().unwrap_or(Json::Null))
        .with("ownerId", claim.get("ownerId").cloned().unwrap_or(Json::Null))
        .with("role", claim.get("role").cloned().unwrap_or(Json::Null))
        .with("generation", claim.get("generation").cloned().unwrap_or(Json::Null))
        .with("state", state)
        .with("reason", reason)
        .with("controller", claim.get("controller").cloned().unwrap_or(Json::Null))
        .with("obligationRef", claim.get("obligationRef").cloned().unwrap_or(Json::Null));
    for key in ["settlementRef", "successorClaimId", "endedAt"] {
        if let Some(value) = claim.get(key) {
            out.set(key, value.clone());
        }
    }
    out
}

pub fn receipt(spec: &str, claim: &Json) -> Json {
    Json::object()
        .with("spec", spec)
        .with("claimId", claim.get("claimId").cloned().unwrap_or(Json::Null))
        .with("generation", claim.get("generation").cloned().unwrap_or(Json::Null))
        .with("ownerId", claim.get("ownerId").cloned().unwrap_or(Json::Null))
}

/// Finds the claim the caller names and checks its generation and credential.
/// Returns the claim's index in `claims`.
pub fn authenticate(claims: &[Json], generation: &str, input: &Json) -> Outcome<usize> {
    let claim_id = required(input, "claimId")?;
    let asserted = required(input, "generation")?;
    let hash = credential_hash(input, "credential")?;
    let index = claims
        .iter()
        .position(|c| c.str("claimId") == Some(claim_id.as_str()))
        .ok_or_else(|| Fail::new("CLAIM_UNAUTHORIZED", "no such claim on this worktree"))?;
    let claim = &claims[index];
    if !sha256::constant_time_eq(claim.str("credentialHash").unwrap_or(""), &hash) {
        return Err(Fail::new("CLAIM_UNAUTHORIZED", "the credential does not match the claim"));
    }
    if asserted != generation || claim.str("generation") != Some(generation) {
        return Err(Fail::new("CLAIM_GENERATION_MISMATCH", "the claim belongs to another generation of this worktree"));
    }
    if ended(claim) {
        return Err(Fail::new("CLAIM_ENDED", format!("the claim was {}", claim.str("state").unwrap_or("ended"))));
    }
    Ok(index)
}

/// Digest binding a request ID to its operation and input; credentials enter only as hashes.
pub fn request_digest(operation: &str, input: &Json) -> String {
    fn scrub(value: &Json) -> Json {
        match value {
            Json::Object(map) => Json::Object(
                map.iter()
                    .map(|(k, v)| match (k.as_str(), v) {
                        ("credential", Json::Str(secret)) => (k.clone(), Json::Str(sha256::hex(secret.as_bytes()))),
                        ("requestId", _) => (k.clone(), Json::Null),
                        _ => (k.clone(), scrub(v)),
                    })
                    .collect(),
            ),
            Json::Array(items) => Json::Array(items.iter().map(scrub).collect()),
            other => other.clone(),
        }
    }
    sha256::hex(format!("{operation}\n{}", scrub(input).dump()).as_bytes())
}

pub fn request_id(input: &Json) -> Outcome<String> {
    let id = required(input, "requestId")?;
    if !valid_id(&id.replace([':', '/', '#'], "-"), 200) {
        return Err(Fail::new("CLAIM_REQUEST_INVALID", "requestId is malformed"));
    }
    Ok(id)
}

/// The recorded result for a replayed request, or a refusal when the ID was used for other input.
pub fn replay(requests: &Json, id: &str, digest: &str) -> Outcome<Option<Json>> {
    match requests.get(id) {
        None => Ok(None),
        Some(previous) if previous.str("digest") == Some(digest) => Ok(previous.get("result").cloned()),
        Some(_) => Err(Fail::new("CLAIM_REPLAY_CONFLICT", "this requestId was already used with different input")),
    }
}
