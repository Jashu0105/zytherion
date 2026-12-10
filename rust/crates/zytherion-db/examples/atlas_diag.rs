#![forbid(unsafe_code)]

//! Strictly read-only MongoDB Atlas compatibility diagnostic for Zytherion AI.
//! SAFETY: Zero writes, updates, deletes, inserts, migrations, createIndex, or dropIndex.
//! Zero secret/hash/token/PII printing.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::Instant;

use bson::{doc, Bson, Document};
use futures::TryStreamExt;
use mongodb::{Client, Database as MongoDbHandle};
use serde_json::{json, Value};
use zytherion_agent::AgentSpec;
use zytherion_db::{collection_name, CollectionBackend, MongoBackend, QueryOptions};
use zytherion_llm::CatalogModel;
use zytherion_security::{decrypt_secret_with_migration, verify_password, RuntimeConfig};

fn load_dotenv_silent() {
    let candidates = [
        Path::new("/Users/jaswanth/Desktop/private-ai/.env"),
        Path::new(".env"),
        Path::new("../.env"),
        Path::new("../../.env"),
        Path::new("../../../.env"),
    ];
    let Some(env_path) = candidates.into_iter().find(|p| p.exists()) else {
        return;
    };
    let Ok(raw) = std::fs::read_to_string(env_path) else {
        return;
    };
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, v)) = trimmed.split_once('=') else {
            continue;
        };
        let key = k.trim();
        if key.is_empty() || std::env::var_os(key).is_some() {
            continue;
        }
        let mut val = v.trim().to_string();
        if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
            || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
        {
            val = val[1..val.len() - 1].to_string();
        }
        std::env::set_var(key, val);
    }
}

fn bson_type_tag(val: Option<&Bson>) -> &'static str {
    match val {
        None => "Missing",
        Some(Bson::Null) => "Null",
        Some(Bson::ObjectId(_)) => "ObjectId",
        Some(Bson::String(s)) => {
            if s.len() == 24 && s.chars().all(|c| c.is_ascii_hexdigit()) {
                "String(24-hex)"
            } else if s.is_empty() {
                "String(empty)"
            } else {
                "String(other)"
            }
        }
        Some(Bson::DateTime(_)) => "DateTime",
        Some(Bson::Boolean(_)) => "Boolean",
        Some(Bson::Int32(_)) => "Int32",
        Some(Bson::Int64(_)) => "Int64",
        Some(Bson::Double(_)) => "Double",
        Some(Bson::Array(_)) => "Array",
        Some(Bson::Document(_)) => "Document",
        Some(_) => "Other",
    }
}

fn bson_id_to_string(val: Option<&Bson>) -> Option<String> {
    match val {
        Some(Bson::ObjectId(oid)) => Some(oid.to_hex()),
        Some(Bson::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        _ => None,
    }
}

fn inspect_bcrypt_format(hash: &str) -> (bool, String) {
    // Standard bcrypt modular crypt format: $2[a|b|y]$CC$<53 chars from ./A-Za-z0-9> (total 60 chars)
    let len = hash.len();
    let prefix_ok = hash.starts_with("$2a$") || hash.starts_with("$2b$") || hash.starts_with("$2y$");
    if !prefix_ok || len != 60 {
        let safe_prefix: String = hash.chars().take(4).collect();
        return (
            false,
            format!("invalid(prefix={safe_prefix:?}, len={len})"),
        );
    }
    let cost_str = &hash[4..6];
    let sep = hash.as_bytes()[6];
    let cost_ok = cost_str.chars().all(|c| c.is_ascii_digit())
        && cost_str
            .parse::<u8>()
            .map(|c| (4..=31).contains(&c))
            .unwrap_or(false);
    let body = &hash[7..];
    let body_ok = body
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '/');
    let valid = sep == b'$' && cost_ok && body_ok;
    let fmt = format!("{}${}... (len={})", &hash[..4], cost_str, len);
    (valid, fmt)
}

fn classify_token_shape(val: Option<&Bson>) -> String {
    match val {
        None => "Missing".into(),
        Some(Bson::Null) => "Null".into(),
        Some(Bson::String(s)) if s.is_empty() => "String(empty)".into(),
        Some(Bson::String(s)) => {
            if s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()) {
                "String(sha256_hex_64)".into()
            } else if s.split('.').count() == 3 {
                format!("String(jwt_like_3_parts, len={})", s.len())
            } else {
                format!("String(len={})", s.len())
            }
        }
        Some(other) => format!("NonString({})", bson_type_tag(Some(other))),
    }
}

fn tally_field(
    tallies: &mut BTreeMap<String, BTreeMap<&'static str, usize>>,
    field: &str,
    val: Option<&Bson>,
) {
    *tallies
        .entry(field.to_string())
        .or_default()
        .entry(bson_type_tag(val))
        .or_insert(0) += 1;
}

async fn read_all_docs(db: &MongoDbHandle, coll_name: &str) -> Result<Vec<Document>, mongodb::error::Error> {
    let coll = db.collection::<Document>(coll_name);
    let cursor = coll.find(doc! {}).await?;
    cursor.try_collect().await
}

fn check_nested_bson_json_quirks(val: &Value, path: &str, out: &mut Vec<String>) {
    match val {
        Value::Object(map) => {
            if map.contains_key("$oid") {
                out.push(format!("{path}:$oid"));
            } else if map.contains_key("$date") {
                out.push(format!("{path}:$date"));
            } else {
                for (k, v) in map {
                    let next = if path.is_empty() {
                        k.clone()
                    } else {
                        format!("{path}.{k}")
                    };
                    check_nested_bson_json_quirks(v, &next, out);
                }
            }
        }
        Value::Array(arr) => {
            if let Some(first) = arr.first() {
                check_nested_bson_json_quirks(first, &format!("{path}[]"), out);
            }
        }
        _ => {}
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    load_dotenv_silent();

    println!("=== ZYTHERION ATLAS READ-ONLY COMPATIBILITY DIAGNOSTIC ===");
    println!("Mode: STRICTLY READ-ONLY (zero writes/updates/deletes/index mutations)");

    let cfg = RuntimeConfig::from_env()?;
    let mongo_uri = cfg
        .mongo_uri
        .as_deref()
        .ok_or("MONGO_URI missing in environment / .env")?;

    println!(
        "Config: node_env={:?}, has_mongo_uri=true, has_cred_key={}, legacy_keys_count={}",
        cfg.node_env,
        !cfg.credential_encryption_key.is_empty(),
        cfg.legacy_credential_keys.len()
    );

    // 1. Connection & Authentication
    let t0 = Instant::now();
    let client = Client::with_uri_str(mongo_uri).await?;
    let default_db_opt = client.default_database();
    let default_db_used_fallback = default_db_opt.is_none();
    let db = default_db_opt.unwrap_or_else(|| client.database("zytherion"));
    let db_name = db.name().to_string();
    let ping_res = db.run_command(doc! { "ping": 1 }).await?;
    let ping_ms = t0.elapsed().as_millis();
    let ping_ok = ping_res.get_f64("ok").ok().or_else(|| ping_res.get_i32("ok").ok().map(|v| v as f64));
    println!(
        "\n[1] Connection & Auth: PASS (db_name={db_name:?}, default_db_fallback={default_db_used_fallback}, ping_ok={ping_ok:?}, latency_ms={ping_ms})"
    );

    // Also test zytherion_db::MongoBackend::connect
    let mongo_backend = MongoBackend::connect(mongo_uri).await?;
    println!(
        "    MongoBackend::connect(): PASS (mode={:?})",
        mongo_backend.mode()
    );

    // 2. Exact collection names & document counts
    let mut atlas_colls = db.list_collection_names().await?;
    atlas_colls.sort();
    println!("\n[2] Exact Atlas Collections ({} total):", atlas_colls.len());
    let mut coll_counts: BTreeMap<String, u64> = BTreeMap::new();
    for cname in &atlas_colls {
        let coll = db.collection::<Document>(cname);
        let exact = coll.count_documents(doc! {}).await?;
        let est = coll.estimated_document_count().await?;
        coll_counts.insert(cname.clone(), exact);
        println!("    - {cname}: count_documents={exact}, estimated={est}");
    }

    let expected_repos = [
        "User",
        "Organization",
        "OrganizationMembership",
        "OrganizationSettings",
        "AIProvider",
        "AIModel",
        "AgentConfiguration",
        "Project",
        "Conversation",
        "Message",
        "FileAttachment",
        "UsageRecord",
        "UserPreferences",
        "AuditLog",
    ];
    let atlas_set: BTreeSet<String> = atlas_colls.iter().cloned().collect();
    let missing_expected: Vec<&str> = expected_repos
        .iter()
        .copied()
        .filter(|r| !atlas_set.contains(collection_name(r)))
        .collect();
    let expected_coll_set: BTreeSet<&str> = expected_repos.iter().map(|r| collection_name(r)).collect();
    let extra_colls: Vec<&String> = atlas_colls
        .iter()
        .filter(|c| !expected_coll_set.contains(c.as_str()))
        .collect();
    println!(
        "    Expected 14 missing in Atlas: {:?}; Extra non-canonical collections in Atlas: {:?}",
        missing_expected, extra_colls
    );

    // Preload collections (read-only) for relationship + field + ID checks
    let mut all_docs: BTreeMap<String, Vec<Document>> = BTreeMap::new();
    for cname in &atlas_colls {
        let docs = read_all_docs(&db, cname).await?;
        all_docs.insert(cname.clone(), docs);
    }

    // 3. BSON ObjectId vs String ID handling across collections
    println!("\n[3] BSON ObjectId vs String ID Handling & Field Type Inventory:");
    let id_fields_map: &[(&str, &[&str])] = &[
        ("users", &["_id", "defaultOrganizationId"]),
        ("organizations", &["_id", "ownerUserId"]),
        ("organizationmemberships", &["_id", "organizationId", "userId", "invitedBy"]),
        ("organizationsettings", &["_id", "organizationId"]),
        ("aiproviders", &["_id", "organizationId"]),
        ("aimodels", &["_id", "organizationId"]),
        ("agentconfigurations", &["_id", "organizationId", "ownerUserId"]),
        ("projects", &["_id", "organizationId", "ownerUserId"]),
        ("conversations", &["_id", "organizationId", "userId", "projectId", "selectedAgentId", "sessionId"]),
        ("messages", &["_id", "organizationId", "conversationId", "userId", "agentId"]),
        ("fileattachments", &["_id", "organizationId", "userId", "conversationId", "projectId"]),
        ("usagerecords", &["_id", "organizationId", "userId", "conversationId", "messageId", "agentId"]),
        ("userpreferences", &["_id", "userId", "organizationId"]),
        ("auditlogs", &["_id", "organizationId", "actorUserId", "resourceId"]),
    ];

    for (cname, fields) in id_fields_map {
        let docs = all_docs.get(*cname).map(Vec::as_slice).unwrap_or(&[]);
        let mut tallies: BTreeMap<String, BTreeMap<&'static str, usize>> = BTreeMap::new();
        let mut all_keys: BTreeSet<String> = BTreeSet::new();
        for d in docs {
            for k in d.keys() {
                all_keys.insert(k.clone());
            }
            for f in *fields {
                tally_field(&mut tallies, f, d.get(*f));
            }
        }
        println!("    {cname} (docs={}):", docs.len());
        for (f, counts) in &tallies {
            println!("      {f}: {counts:?}");
        }
        if !all_keys.is_empty() {
            println!("      keys_union: {:?}", all_keys.into_iter().collect::<Vec<_>>());
        }
    }

    // Also inspect any extra collections' keys & _id types
    for cname in &extra_colls {
        let docs = all_docs.get(cname.as_str()).map(Vec::as_slice).unwrap_or(&[]);
        let mut tallies: BTreeMap<String, BTreeMap<&'static str, usize>> = BTreeMap::new();
        let mut all_keys: BTreeSet<String> = BTreeSet::new();
        for d in docs {
            for k in d.keys() {
                all_keys.insert(k.clone());
            }
            tally_field(&mut tallies, "_id", d.get("_id"));
        }
        println!("    [EXTRA] {cname} (docs={}): _id={:?}, keys={:?}", docs.len(), tallies.get("_id"), all_keys.into_iter().collect::<Vec<_>>());
    }

    // 4. Users & bcrypt hash format validity
    println!("\n[4] Users & Bcrypt Hash Format Validity:");
    let users = all_docs.get("users").map(Vec::as_slice).unwrap_or(&[]);
    let mut bcrypt_valid_count = 0usize;
    let mut bcrypt_invalid_count = 0usize;
    let mut format_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut verified_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut refresh_shapes: BTreeMap<String, usize> = BTreeMap::new();
    let mut reset_shapes: BTreeMap<String, usize> = BTreeMap::new();
    let mut probe_reject_ok = 0usize;

    for u in users {
        match u.get("password").and_then(Bson::as_str) {
            Some(pw_hash) => {
                let (valid, fmt) = inspect_bcrypt_format(pw_hash);
                if valid {
                    bcrypt_valid_count += 1;
                } else {
                    bcrypt_invalid_count += 1;
                }
                *format_counts.entry(fmt).or_insert(0) += 1;
                if !verify_password("__zytherion_invalid_probe__", pw_hash) {
                    probe_reject_ok += 1;
                }
            }
            None => {
                bcrypt_invalid_count += 1;
                *format_counts
                    .entry(format!("non_string({})", bson_type_tag(u.get("password"))))
                    .or_insert(0) += 1;
            }
        }
        let ver_tag = match u.get("verified") {
            Some(Bson::Boolean(b)) => b.to_string(),
            other => bson_type_tag(other).to_string(),
        };
        *verified_counts.entry(ver_tag).or_insert(0) += 1;
        *refresh_shapes.entry(classify_token_shape(u.get("refreshToken"))).or_insert(0) += 1;
        *reset_shapes.entry(classify_token_shape(u.get("resetToken"))).or_insert(0) += 1;
    }
    println!(
        "    total_users={}, bcrypt_valid={}, bcrypt_invalid={}, verify_password_probe_clean_reject={}/{}",
        users.len(), bcrypt_valid_count, bcrypt_invalid_count, probe_reject_ok, users.len()
    );
    println!("    password_formats: {format_counts:?}");
    println!("    verified_flags: {verified_counts:?}");
    println!("    refreshToken_shapes: {refresh_shapes:?}");
    println!("    resetToken_shapes: {reset_shapes:?}");

    // 5. Encrypted AIProvider credential envelope (v: 2) & decryptability
    println!("\n[5] AIProvider Encrypted Credential Envelope (v: 2) & Decryptability:");
    let providers = all_docs.get("aiproviders").map(Vec::as_slice).unwrap_or(&[]);
    let mut prov_total = 0usize;
    let mut prov_with_key = 0usize;
    let mut prov_decrypt_ok = 0usize;
    let mut prov_decrypt_fail = 0usize;
    let mut prov_used_legacy = 0usize;
    for (idx, p) in providers.iter().enumerate() {
        prov_total += 1;
        let pkey = p.get_str("providerKey").unwrap_or("<missing>");
        let adapter = p.get_str("adapterType").unwrap_or("<missing>");
        let status = p.get_str("status").unwrap_or("<missing>");
        let enabled = p.get_bool("enabled").ok();
        let has_base_url = p.get_str("baseUrl").map(|s| !s.is_empty()).unwrap_or(false);
        let enc_bson = p.get("encryptedApiKey");
        match enc_bson {
            Some(Bson::String(enc)) if !enc.trim().is_empty() => {
                prov_with_key += 1;
                let env_summary = match serde_json::from_str::<Value>(enc) {
                    Ok(v) => {
                        let ver = v.get("v").and_then(|x| x.as_u64());
                        let b64_decoded_len = |k: &str| -> Option<usize> {
                            let s = v.get(k)?.as_str()?;
                            if s.is_empty() || s.len() % 4 != 0 {
                                return None;
                            }
                            let pad = s.bytes().rev().take(2).take_while(|&b| b == b'=').count();
                            ((s.len() / 4) * 3).checked_sub(pad)
                        };
                        let iv_len = b64_decoded_len("iv");
                        let tag_len = b64_decoded_len("tag");
                        let data_len = b64_decoded_len("data");
                        format!("json(v={ver:?}, iv_bytes={iv_len:?}, tag_bytes={tag_len:?}, ct_bytes={data_len:?})")
                    }
                    Err(_) => format!("non_json(len={})", enc.len()),
                };
                match decrypt_secret_with_migration(
                    enc,
                    &cfg.credential_encryption_key,
                    &cfg.legacy_credential_keys,
                ) {
                    Ok(dec) => {
                        prov_decrypt_ok += 1;
                        if dec.used_legacy_key {
                            prov_used_legacy += 1;
                        }
                        println!(
                            "    provider[{idx}]: key={pkey}, adapter={adapter}, enabled={enabled:?}, status={status}, has_base_url={has_base_url}, envelope={env_summary}, decrypt_ok=true, used_legacy_key={}, plaintext_non_empty={}",
                            dec.used_legacy_key,
                            !dec.plaintext.is_empty()
                        );
                    }
                    Err(e) => {
                        prov_decrypt_fail += 1;
                        println!(
                            "    provider[{idx}]: key={pkey}, adapter={adapter}, enabled={enabled:?}, status={status}, has_base_url={has_base_url}, envelope={env_summary}, decrypt_ok=false, err={e}"
                        );
                    }
                }
            }
            other => {
                println!(
                    "    provider[{idx}]: key={pkey}, adapter={adapter}, enabled={enabled:?}, status={status}, has_base_url={has_base_url}, encryptedApiKey={}",
                    bson_type_tag(other)
                );
            }
        }
    }
    println!(
        "    summary: total={prov_total}, with_encrypted_key={prov_with_key}, decrypt_ok={prov_decrypt_ok}, decrypt_fail={prov_decrypt_fail}, used_legacy_key={prov_used_legacy}"
    );

    // 6. Conversations, embedded/linked messages, and legacy conversations missing organizationId
    println!("\n[6] Conversations, Embedded/Linked Messages & Legacy Missing organizationId:");
    let convs = all_docs.get("conversations").map(Vec::as_slice).unwrap_or(&[]);
    let msgs = all_docs.get("messages").map(Vec::as_slice).unwrap_or(&[]);

    let mut conv_ids: BTreeSet<String> = BTreeSet::new();
    let mut conv_missing_org = 0usize;
    let mut conv_missing_user = 0usize;
    let mut conv_with_embedded_msgs = 0usize;
    let mut conv_embedded_msgs_total = 0usize;
    let mut conv_with_session_id = 0usize;
    let mut conv_last_msg_types: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut conv_created_types: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut conv_declared_msg_counts: BTreeMap<String, i64> = BTreeMap::new();

    for c in convs {
        if let Some(cid) = bson_id_to_string(c.get("_id")) {
            conv_ids.insert(cid.clone());
            let mc = c
                .get("messageCount")
                .and_then(|v| match v {
                    Bson::Int32(n) => Some(*n as i64),
                    Bson::Int64(n) => Some(*n),
                    _ => None,
                })
                .unwrap_or(-1);
            conv_declared_msg_counts.insert(cid, mc);
        }
        if bson_id_to_string(c.get("organizationId")).is_none() {
            conv_missing_org += 1;
        }
        if bson_id_to_string(c.get("userId")).is_none() {
            conv_missing_user += 1;
        }
        if let Some(Bson::Array(arr)) = c.get("messages") {
            conv_with_embedded_msgs += 1;
            conv_embedded_msgs_total += arr.len();
        }
        if c.contains_key("sessionId") && !matches!(c.get("sessionId"), Some(Bson::Null)) {
            conv_with_session_id += 1;
        }
        *conv_last_msg_types.entry(bson_type_tag(c.get("lastMessageAt"))).or_insert(0) += 1;
        *conv_created_types.entry(bson_type_tag(c.get("createdAt"))).or_insert(0) += 1;
    }

    let mut msg_missing_org = 0usize;
    let mut msg_missing_user = 0usize;
    let mut msg_missing_conv = 0usize;
    let mut msg_orphan_conv = 0usize;
    let mut msg_roles: BTreeMap<String, usize> = BTreeMap::new();
    let mut msg_created_types: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut msg_counts_by_conv: BTreeMap<String, i64> = BTreeMap::new();

    for m in msgs {
        if bson_id_to_string(m.get("organizationId")).is_none() {
            msg_missing_org += 1;
        }
        if bson_id_to_string(m.get("userId")).is_none() {
            msg_missing_user += 1;
        }
        match bson_id_to_string(m.get("conversationId")) {
            Some(cid) => {
                *msg_counts_by_conv.entry(cid.clone()).or_insert(0) += 1;
                if !conv_ids.contains(&cid) {
                    msg_orphan_conv += 1;
                }
            }
            None => msg_missing_conv += 1,
        }
        let role = m.get_str("role").unwrap_or("<non-string>").to_string();
        *msg_roles.entry(role).or_insert(0) += 1;
        *msg_created_types.entry(bson_type_tag(m.get("createdAt"))).or_insert(0) += 1;
    }

    let mut msg_count_mismatches = 0usize;
    for (cid, declared) in &conv_declared_msg_counts {
        let linked = *msg_counts_by_conv.get(cid).unwrap_or(&0);
        if *declared != linked {
            msg_count_mismatches += 1;
        }
    }

    println!(
        "    conversations: total={}, missing_organizationId={}, missing_userId={}, with_embedded_messages_array={} (embedded_items={}), with_non_null_sessionId={}",
        convs.len(), conv_missing_org, conv_missing_user, conv_with_embedded_msgs, conv_embedded_msgs_total, conv_with_session_id
    );
    println!("      lastMessageAt_types={conv_last_msg_types:?}, createdAt_types={conv_created_types:?}");
    println!(
        "    messages: total={}, missing_organizationId={}, missing_userId={}, missing_conversationId={}, orphaned_conversationId={}, roles={:?}, createdAt_types={:?}",
        msgs.len(), msg_missing_org, msg_missing_user, msg_missing_conv, msg_orphan_conv, msg_roles, msg_created_types
    );
    println!("    conversation messageCount vs linked messages count mismatches: {msg_count_mismatches}/{}", convs.len());

    // 7. UserPreferences, Organization & OrganizationMembership relationships, and existing indexes
    println!("\n[7] Relationships (Users / Orgs / Memberships / Settings / Preferences) & Existing Indexes:");
    let orgs = all_docs.get("organizations").map(Vec::as_slice).unwrap_or(&[]);
    let memberships = all_docs.get("organizationmemberships").map(Vec::as_slice).unwrap_or(&[]);
    let settings = all_docs.get("organizationsettings").map(Vec::as_slice).unwrap_or(&[]);
    let prefs = all_docs.get("userpreferences").map(Vec::as_slice).unwrap_or(&[]);

    let user_id_set: BTreeSet<String> = users.iter().filter_map(|u| bson_id_to_string(u.get("_id"))).collect();
    let org_id_set: BTreeSet<String> = orgs.iter().filter_map(|o| bson_id_to_string(o.get("_id"))).collect();

    let mut active_memberships_by_user: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut membership_orphan_org = 0usize;
    let mut membership_orphan_user = 0usize;
    let mut membership_roles: BTreeMap<String, usize> = BTreeMap::new();
    let mut membership_statuses: BTreeMap<String, usize> = BTreeMap::new();

    for m in memberships {
        let uid = bson_id_to_string(m.get("userId"));
        let oid = bson_id_to_string(m.get("organizationId"));
        let role = m.get_str("role").unwrap_or("<missing>").to_string();
        let status = m.get_str("status").unwrap_or("<missing>").to_string();
        *membership_roles.entry(role).or_insert(0) += 1;
        *membership_statuses.entry(status.clone()).or_insert(0) += 1;
        if let Some(ref u) = uid {
            if !user_id_set.contains(u) {
                membership_orphan_user += 1;
            }
        }
        if let Some(ref o) = oid {
            if !org_id_set.contains(o) {
                membership_orphan_org += 1;
            }
        }
        if status == "active" {
            if let (Some(u), Some(o)) = (uid, oid) {
                active_memberships_by_user.entry(u).or_default().push(o);
            }
        }
    }

    let users_with_active_mem = user_id_set
        .iter()
        .filter(|uid| active_memberships_by_user.contains_key(*uid))
        .count();
    let users_with_valid_default_org = users
        .iter()
        .filter(|u| {
            bson_id_to_string(u.get("defaultOrganizationId"))
                .map(|oid| org_id_set.contains(&oid))
                .unwrap_or(false)
        })
        .count();

    let prefs_by_user: BTreeSet<String> = prefs
        .iter()
        .filter_map(|p| bson_id_to_string(p.get("userId")))
        .collect();
    let users_with_prefs = user_id_set.iter().filter(|u| prefs_by_user.contains(*u)).count();
    let prefs_valid_org = prefs
        .iter()
        .filter(|p| {
            bson_id_to_string(p.get("organizationId"))
                .map(|oid| org_id_set.contains(&oid))
                .unwrap_or(false)
        })
        .count();
    let prefs_saved_prompts_count: usize = prefs
        .iter()
        .filter_map(|p| p.get_array("savedPrompts").ok().map(|a| a.len()))
        .sum();

    let settings_orgs: BTreeSet<String> = settings
        .iter()
        .filter_map(|s| bson_id_to_string(s.get("organizationId")))
        .collect();
    let orgs_with_settings = org_id_set.iter().filter(|o| settings_orgs.contains(*o)).count();

    println!(
        "    users={}, users_with_active_membership={}, users_with_valid_defaultOrg={}, users_with_UserPreferences={}",
        users.len(), users_with_active_mem, users_with_valid_default_org, users_with_prefs
    );
    println!(
        "    orgs={}, orgs_with_OrganizationSettings={}, memberships={}, roles={:?}, statuses={:?}, orphan_user={}, orphan_org={}",
        orgs.len(), orgs_with_settings, memberships.len(), membership_roles, membership_statuses, membership_orphan_user, membership_orphan_org
    );
    println!(
        "    userpreferences={}, valid_org_ref={}, total_savedPrompts={}",
        prefs.len(), prefs_valid_org, prefs_saved_prompts_count
    );

    println!("\n    Existing Atlas Indexes (list_indexes read-only):");
    for cname in &atlas_colls {
        let coll = db.collection::<Document>(cname);
        let mut idx_cursor = coll.list_indexes().await?;
        let mut idx_summaries = Vec::new();
        while let Some(idx) = idx_cursor.try_next().await? {
            let name = idx
                .options
                .as_ref()
                .and_then(|o| o.name.as_deref())
                .unwrap_or("<unnamed>");
            let unique = idx
                .options
                .as_ref()
                .and_then(|o| o.unique)
                .unwrap_or(false);
            let sparse = idx
                .options
                .as_ref()
                .and_then(|o| o.sparse)
                .unwrap_or(false);
            let expire = idx
                .options
                .as_ref()
                .and_then(|o| o.expire_after)
                .map(|d| d.as_secs());
            idx_summaries.push(format!(
                "{name} keys={} unique={unique} sparse={sparse} ttl={expire:?}",
                idx.keys
            ));
        }
        println!("      {cname} ({} indexes):", idx_summaries.len());
        for s in idx_summaries {
            println!("        - {s}");
        }
    }

    // 8. Real Rust serde/BSON deserialization behavior & MongoBackend query parity
    println!("\n[8] Real Rust Serde/BSON Deserialization & MongoBackend Query Behavior:");
    for cname in &atlas_colls {
        let matched_repo = expected_repos
            .iter()
            .copied()
            .find(|r| collection_name(r) == cname.as_str())
            .unwrap_or(cname.as_str());
        let json_docs = mongo_backend
            .find(matched_repo, json!({}), QueryOptions { sort: None, limit: Some(10) })
            .await?;
        let mut quirks = BTreeSet::new();
        for d in &json_docs {
            let mut found = Vec::new();
            check_nested_bson_json_quirks(d, "", &mut found);
            for q in found {
                quirks.insert(q);
            }
        }
        println!(
            "    MongoBackend::find({matched_repo:?}, limit=10): returned={}, nested_bson_extended_json_paths={:?}",
            json_docs.len(),
            quirks.into_iter().collect::<Vec<_>>()
        );
    }

    // Test MongoBackend::find_by_id and string-ID filter lookups against real Atlas records
    if let Some(u0) = users.first() {
        if let Some(uid) = bson_id_to_string(u0.get("_id")) {
            let found_by_id = mongo_backend.find_by_id("User", &uid).await?.is_some();
            let found_mem = mongo_backend
                .find("OrganizationMembership", json!({ "userId": uid }), QueryOptions::default())
                .await?
                .len();
            let found_pref = mongo_backend
                .find_one("UserPreferences", json!({ "userId": uid }))
                .await?
                .is_some();
            println!(
                "    Lookup probe for user[0]: find_by_id={found_by_id}, memberships_by_string_userId={found_mem}, prefs_by_string_userId={found_pref}"
            );
        }
    }
    if let Some(o0) = orgs.first() {
        if let Some(oid) = bson_id_to_string(o0.get("_id")) {
            let found_org = mongo_backend.find_by_id("Organization", &oid).await?.is_some();
            let found_settings = mongo_backend
                .find_one("OrganizationSettings", json!({ "organizationId": oid }))
                .await?
                .is_some();
            let found_convs = mongo_backend
                .find("Conversation", json!({ "organizationId": oid }), QueryOptions { sort: None, limit: Some(5) })
                .await?
                .len();
            println!(
                "    Lookup probe for org[0]: find_by_id={found_org}, settings_by_string_orgId={found_settings}, convs_by_string_orgId(limit5)={found_convs}"
            );
        }
    }
    if let Some(c0) = convs.first() {
        if let Some(cid) = bson_id_to_string(c0.get("_id")) {
            let found_conv = mongo_backend.find_by_id("Conversation", &cid).await?.is_some();
            let found_msgs = mongo_backend
                .find("Message", json!({ "conversationId": cid }), QueryOptions::default())
                .await?
                .len();
            println!(
                "    Lookup probe for conv[0]: find_by_id={found_conv}, msgs_by_string_convId={found_msgs}"
            );
        }
    }

    // Test AgentSpec deserialization on Atlas agentconfigurations (as used by routes_chat.rs:59)
    let agents_json = mongo_backend
        .find("AgentConfiguration", json!({}), QueryOptions::default())
        .await?;
    let mut agent_serde_ok = 0usize;
    let mut agent_serde_err = 0usize;
    let mut agent_sample_err: Option<String> = None;
    for a in &agents_json {
        match serde_json::from_value::<AgentSpec>(a.clone()) {
            Ok(_) => agent_serde_ok += 1,
            Err(e) => {
                agent_serde_err += 1;
                if agent_sample_err.is_none() {
                    agent_sample_err = Some(e.to_string());
                }
            }
        }
    }
    println!(
        "    AgentSpec serde_json::from_value on Atlas agentconfigurations: total={}, ok={}, err={}, sample_err={:?}",
        agents_json.len(), agent_serde_ok, agent_serde_err, agent_sample_err
    );

    // Test CatalogModel deserialization on Atlas aimodels
    let models_json = mongo_backend
        .find("AIModel", json!({}), QueryOptions::default())
        .await?;
    let mut model_serde_ok = 0usize;
    let mut model_serde_err = 0usize;
    let mut model_sample_err: Option<String> = None;
    for m in &models_json {
        match serde_json::from_value::<CatalogModel>(m.clone()) {
            Ok(_) => model_serde_ok += 1,
            Err(e) => {
                model_serde_err += 1;
                if model_sample_err.is_none() {
                    model_sample_err = Some(e.to_string());
                }
            }
        }
    }
    println!(
        "    CatalogModel serde_json::from_value on Atlas aimodels: total={}, ok={}, err={}, sample_err={:?}",
        models_json.len(), model_serde_ok, model_serde_err, model_sample_err
    );

    println!("\n=== DIAGNOSTIC COMPLETE (READ-ONLY) ===");
    Ok(())
}
