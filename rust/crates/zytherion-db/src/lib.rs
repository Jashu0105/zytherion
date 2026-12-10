#![forbid(unsafe_code)]

//! Unified Zytherion Data Access Layer (`mongodb` v3 Atlas driver with `autoIndex: false`
//! semantics across all 14 existing collections + non-production atomic `LocalStore`).

pub mod bootstrap;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use async_trait::async_trait;
use bson::{doc, oid::ObjectId, Bson, Document};
use chrono::Utc;
use futures::TryStreamExt;
use mongodb::{
    options::{ClientOptions, FindOptions},
    Client, Database as MongoDbHandle,
};
use rand::RngCore;
use regex::Regex;
use serde_json::{json, Map, Value};
use thiserror::Error;
use zytherion_security::RuntimeConfig;

/// Canonical collection mapping matching Mongoose's pluralized MongoDB collection names.
pub fn collection_name(repo_name: &str) -> &str {
    match repo_name {
        "User" => "users",
        "Organization" => "organizations",
        "OrganizationMembership" => "organizationmemberships",
        "OrganizationSettings" => "organizationsettings",
        "AIProvider" => "aiproviders",
        "AIModel" => "aimodels",
        "AgentConfiguration" => "agentconfigurations",
        "Project" => "projects",
        "Conversation" => "conversations",
        "Message" => "messages",
        "FileAttachment" => "fileattachments",
        "UsageRecord" => "usagerecords",
        "UserPreferences" => "userpreferences",
        "AuditLog" => "auditlogs",
        other => other,
    }
}

#[derive(Debug, Error)]
pub enum DbError {
    #[error("fail-closed database error: LocalStore cannot be used in production")]
    FailClosedLocalStoreInProduction,

    #[error("database not initialized")]
    NotConnected,

    #[error("mongodb driver error: {0}")]
    Mongo(#[from] mongodb::error::Error),

    #[error("bson error: {0}")]
    Bson(String),

    #[error("local store I/O error: {0}")]
    Io(#[from] std::io::Error),
}

pub fn generate_object_id() -> String {
    let mut b = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut b);
    hex_encode(&b)
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Debug, Clone, Default)]
pub struct QueryOptions {
    pub sort: Option<(String, i32)>,
    pub limit: Option<i64>,
}

#[async_trait]
pub trait CollectionBackend: Send + Sync {
    fn mode(&self) -> &'static str;
    async fn ping(&self) -> Result<(), DbError>;
    async fn find(&self, repo_name: &str, filter: Value, opts: QueryOptions) -> Result<Vec<Value>, DbError>;
    async fn find_one(&self, repo_name: &str, filter: Value) -> Result<Option<Value>, DbError>;
    async fn find_by_id(&self, repo_name: &str, id: &str) -> Result<Option<Value>, DbError>;
    async fn create(&self, repo_name: &str, doc: Value) -> Result<Value, DbError>;
    async fn update_one(&self, repo_name: &str, filter: Value, updates: Value) -> Result<Option<Value>, DbError>;
    async fn delete_one(&self, repo_name: &str, filter: Value) -> Result<u64, DbError>;
    async fn delete_many(&self, repo_name: &str, filter: Value) -> Result<u64, DbError>;
}

// ---------------------------------------------------------------------------
// 1. Atomic File-Backed LocalStore (Non-Production Dev/Test Only)
// ---------------------------------------------------------------------------

pub struct LocalStoreBackend {
    file_path: Option<PathBuf>,
    collections: Arc<RwLock<HashMap<String, Vec<Value>>>>,
}

impl LocalStoreBackend {
    pub fn in_memory() -> Self {
        Self {
            file_path: None,
            collections: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn open_file(path: PathBuf) -> Result<Self, DbError> {
        let initial = if path.exists() {
            let raw = std::fs::read_to_string(&path)?;
            serde_json::from_str::<HashMap<String, Vec<Value>>>(&raw).unwrap_or_default()
        } else {
            HashMap::new()
        };
        Ok(Self {
            file_path: Some(path),
            collections: Arc::new(RwLock::new(initial)),
        })
    }

    fn persist_if_file(&self, data: &HashMap<String, Vec<Value>>) -> Result<(), DbError> {
        let Some(path) = &self.file_path else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(data).unwrap_or_default())?;
        std::fs::rename(&tmp, path)?;
        Ok(())
    }
}

fn get_nested<'a>(doc: &'a Value, path: &str) -> Option<&'a Value> {
    let mut cur = doc;
    for part in path.split('.') {
        cur = cur.get(part)?;
    }
    Some(cur)
}

fn val_to_cmp_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".into(),
        other => other.to_string(),
    }
}

fn matches_filter(doc: &Value, filter: &Value) -> bool {
    let Some(obj) = filter.as_object() else {
        return true;
    };
    for (key, cond) in obj {
        if key == "$or" {
            if let Some(arr) = cond.as_array() {
                if !arr.iter().any(|sub| matches_filter(doc, sub)) {
                    return false;
                }
                continue;
            }
        }
        let val_opt = get_nested(doc, key);
        if let Some(cond_obj) = cond.as_object() {
            let val_str = val_opt.map(val_to_cmp_string).unwrap_or_default();
            if let Some(gt) = cond_obj.get("$gt") {
                if val_opt.is_none() || val_str <= val_to_cmp_string(gt) {
                    return false;
                }
            }
            if let Some(gte) = cond_obj.get("$gte") {
                if val_opt.is_none() || val_str < val_to_cmp_string(gte) {
                    return false;
                }
            }
            if let Some(lt) = cond_obj.get("$lt") {
                if val_opt.is_none() || val_str >= val_to_cmp_string(lt) {
                    return false;
                }
            }
            if let Some(lte) = cond_obj.get("$lte") {
                if val_opt.is_none() || val_str > val_to_cmp_string(lte) {
                    return false;
                }
            }
            if let Some(ne) = cond_obj.get("$ne") {
                if val_str == val_to_cmp_string(ne) {
                    return false;
                }
            }
            if let Some(in_arr) = cond_obj.get("$in").and_then(|v| v.as_array()) {
                let targets: Vec<String> = in_arr.iter().map(val_to_cmp_string).collect();
                if val_opt.is_none() || !targets.contains(&val_str) {
                    return false;
                }
            }
            if let Some(pat) = cond_obj.get("$regex").and_then(|v| v.as_str()) {
                let opts = cond_obj.get("$options").and_then(|v| v.as_str()).unwrap_or("");
                let full_pat = if opts.contains('i') {
                    format!("(?i){pat}")
                } else {
                    pat.to_string()
                };
                if let Ok(re) = Regex::new(&full_pat) {
                    if !re.is_match(&val_str) {
                        return false;
                    }
                }
            }
            continue;
        }
        if cond.is_null() {
            if val_opt.is_some_and(|v| !v.is_null()) {
                return false;
            }
            continue;
        }
        let Some(actual) = val_opt else {
            return false;
        };
        if val_to_cmp_string(actual) != val_to_cmp_string(cond) {
            return false;
        }
    }
    true
}

#[async_trait]
impl CollectionBackend for LocalStoreBackend {
    fn mode(&self) -> &'static str {
        "local"
    }

    async fn ping(&self) -> Result<(), DbError> {
        Ok(())
    }

    async fn find(&self, repo_name: &str, filter: Value, opts: QueryOptions) -> Result<Vec<Value>, DbError> {
        let mut rows: Vec<Value> = {
            let g = self.collections.read().unwrap();
            g.get(repo_name)
                .map(|vec| vec.iter().filter(|d| matches_filter(d, &filter)).cloned().collect())
                .unwrap_or_default()
        };
        if let Some((sort_key, dir)) = opts.sort {
            rows.sort_by(|a, b| {
                let ak = get_nested(a, &sort_key).map(val_to_cmp_string);
                let bk = get_nested(b, &sort_key).map(val_to_cmp_string);
                let ord = ak.cmp(&bk);
                if dir < 0 {
                    ord.reverse()
                } else {
                    ord
                }
            });
        }
        if let Some(limit) = opts.limit {
            if limit >= 0 {
                rows.truncate(limit as usize);
            }
        }
        Ok(rows)
    }

    async fn find_one(&self, repo_name: &str, filter: Value) -> Result<Option<Value>, DbError> {
        let g = self.collections.read().unwrap();
        Ok(g.get(repo_name)
            .and_then(|vec| vec.iter().find(|d| matches_filter(d, &filter)).cloned()))
    }

    async fn find_by_id(&self, repo_name: &str, id: &str) -> Result<Option<Value>, DbError> {
        self.find_one(repo_name, json!({ "_id": id })).await
    }

    async fn create(&self, repo_name: &str, mut doc: Value) -> Result<Value, DbError> {
        let now = Utc::now().to_rfc3339();
        if let Some(obj) = doc.as_object_mut() {
            obj.entry("_id").or_insert_with(|| Value::String(generate_object_id()));
            obj.entry("createdAt").or_insert_with(|| Value::String(now.clone()));
            obj.entry("updatedAt").or_insert_with(|| Value::String(now));
        }
        let mut g = self.collections.write().unwrap();
        g.entry(repo_name.into()).or_default().push(doc.clone());
        self.persist_if_file(&g)?;
        Ok(doc)
    }

    async fn update_one(&self, repo_name: &str, filter: Value, updates: Value) -> Result<Option<Value>, DbError> {
        let mut g = self.collections.write().unwrap();
        let Some(vec) = g.get_mut(repo_name) else {
            return Ok(None);
        };
        let Some(target) = vec.iter_mut().find(|d| matches_filter(d, &filter)) else {
            return Ok(None);
        };
        if let (Some(t_obj), Some(u_obj)) = (target.as_object_mut(), updates.as_object()) {
            let payload = u_obj.get("$set").and_then(|v| v.as_object()).unwrap_or(u_obj);
            for (k, v) in payload {
                t_obj.insert(k.clone(), v.clone());
            }
            t_obj.insert("updatedAt".into(), Value::String(Utc::now().to_rfc3339()));
        }
        let res = target.clone();
        self.persist_if_file(&g)?;
        Ok(Some(res))
    }

    async fn delete_one(&self, repo_name: &str, filter: Value) -> Result<u64, DbError> {
        let mut g = self.collections.write().unwrap();
        let Some(vec) = g.get_mut(repo_name) else {
            return Ok(0);
        };
        if let Some(pos) = vec.iter().position(|d| matches_filter(d, &filter)) {
            vec.remove(pos);
            self.persist_if_file(&g)?;
            return Ok(1);
        }
        Ok(0)
    }

    async fn delete_many(&self, repo_name: &str, filter: Value) -> Result<u64, DbError> {
        let mut g = self.collections.write().unwrap();
        let Some(vec) = g.get_mut(repo_name) else {
            return Ok(0);
        };
        let before = vec.len();
        vec.retain(|d| !matches_filter(d, &filter));
        let deleted = (before - vec.len()) as u64;
        if deleted > 0 {
            self.persist_if_file(&g)?;
        }
        Ok(deleted)
    }
}

// ---------------------------------------------------------------------------
// 2. Production MongoDB Atlas Backend (`autoIndex: false` invariant preserved)
// ---------------------------------------------------------------------------

pub struct MongoBackend {
    db: MongoDbHandle,
}

impl MongoBackend {
    pub async fn connect(uri: &str) -> Result<Self, DbError> {
        let mut opts = ClientOptions::parse(uri).await?;
        opts.connect_timeout = Some(Duration::from_secs(10));
        opts.server_selection_timeout = Some(Duration::from_secs(10));
        opts.max_pool_size = Some(20);
        opts.min_pool_size = Some(1);
        opts.max_idle_time = Some(Duration::from_secs(60));
        let client = Client::with_options(opts)?;
        let default_db = client
            .default_database()
            .unwrap_or_else(|| client.database("zytherion"));
        // Ping read-only to confirm cluster reachability without touching any indexes
        default_db.run_command(doc! { "ping": 1 }).await?;
        Ok(Self { db: default_db })
    }
}

fn json_val_to_bson(val: &Value, key_hint: &str) -> Option<Bson> {
    if key_hint == "_id" {
        if let Some(s) = val.as_str() {
            if let Ok(oid) = ObjectId::parse_str(s) {
                return Some(Bson::ObjectId(oid));
            }
        }
    }
    if let Some(s) = val.as_str() {
        if key_hint.ends_with("At") || key_hint.ends_with("Expiry") || key_hint == "$gt" || key_hint == "$gte" || key_hint == "$lt" || key_hint == "$lte" {
            if let Ok(dt) = bson::DateTime::parse_rfc3339_str(s) {
                return Some(Bson::DateTime(dt));
            }
        }
    }
    if let Some(obj) = val.as_object() {
        let mut sub = Document::new();
        for (sk, sv) in obj {
            let hint = if sk.starts_with('$') { sk.as_str() } else { key_hint };
            if let Some(b) = json_val_to_bson(sv, hint) {
                sub.insert(sk.clone(), b);
            }
        }
        return Some(Bson::Document(sub));
    }
    bson::to_bson(val).ok()
}

fn json_to_bson_filter(val: &Value) -> Document {
    let mut doc = Document::new();
    let Some(obj) = val.as_object() else {
        return doc;
    };
    for (k, v) in obj {
        if let Some(b) = json_val_to_bson(v, k) {
            doc.insert(k.clone(), b);
        }
    }
    doc
}

fn bson_doc_to_json(doc: Document) -> Value {
    let mut map = Map::new();
    for (k, v) in doc {
        let jv = match v {
            Bson::ObjectId(oid) => Value::String(oid.to_hex()),
            Bson::DateTime(dt) => Value::String(dt.try_to_rfc3339_string().unwrap_or_default()),
            other => serde_json::to_value(other).unwrap_or(Value::Null),
        };
        map.insert(k, jv);
    }
    Value::Object(map)
}

#[async_trait]
impl CollectionBackend for MongoBackend {
    fn mode(&self) -> &'static str {
        "mongodb"
    }

    async fn ping(&self) -> Result<(), DbError> {
        self.db.run_command(doc! { "ping": 1 }).await?;
        Ok(())
    }

    async fn find(&self, repo_name: &str, filter: Value, opts: QueryOptions) -> Result<Vec<Value>, DbError> {
        let coll = self.db.collection::<Document>(collection_name(repo_name));
        let mut find_opts = FindOptions::default();
        if let Some((k, dir)) = opts.sort {
            find_opts.sort = Some(doc! { k: dir });
        }
        if let Some(limit) = opts.limit {
            find_opts.limit = Some(limit);
        }
        let cursor = coll
            .find(json_to_bson_filter(&filter))
            .with_options(find_opts)
            .await?;
        let docs: Vec<Document> = cursor.try_collect().await?;
        Ok(docs.into_iter().map(bson_doc_to_json).collect())
    }

    async fn find_one(&self, repo_name: &str, filter: Value) -> Result<Option<Value>, DbError> {
        let coll = self.db.collection::<Document>(collection_name(repo_name));
        let found = coll.find_one(json_to_bson_filter(&filter)).await?;
        Ok(found.map(bson_doc_to_json))
    }

    async fn find_by_id(&self, repo_name: &str, id: &str) -> Result<Option<Value>, DbError> {
        self.find_one(repo_name, json!({ "_id": id })).await
    }

    async fn create(&self, repo_name: &str, mut val: Value) -> Result<Value, DbError> {
        let coll = self.db.collection::<Document>(collection_name(repo_name));
        let now = bson::DateTime::now();
        let mut doc = bson::to_document(&val).map_err(|e| DbError::Bson(e.to_string()))?;
        if let Some(Bson::String(s)) = doc.get("_id") {
            if let Ok(oid) = ObjectId::parse_str(s) {
                doc.insert("_id", Bson::ObjectId(oid));
            }
        } else {
            let oid = ObjectId::new();
            doc.insert("_id", Bson::ObjectId(oid));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("_id".into(), Value::String(oid.to_hex()));
            }
        }
        doc.entry("createdAt".into()).or_insert(Bson::DateTime(now));
        doc.entry("updatedAt".into()).or_insert(Bson::DateTime(now));
        coll.insert_one(doc.clone()).await?;
        Ok(bson_doc_to_json(doc))
    }

    async fn update_one(&self, repo_name: &str, filter: Value, updates: Value) -> Result<Option<Value>, DbError> {
        let coll = self.db.collection::<Document>(collection_name(repo_name));
        let mut set_doc = if let Some(inner) = updates.get("$set") {
            bson::to_document(inner).map_err(|e| DbError::Bson(e.to_string()))?
        } else {
            bson::to_document(&updates).map_err(|e| DbError::Bson(e.to_string()))?
        };
        set_doc.insert("updatedAt", bson::DateTime::now());
        coll.update_one(json_to_bson_filter(&filter), doc! { "$set": set_doc })
            .await?;
        self.find_one(repo_name, filter).await
    }

    async fn delete_one(&self, repo_name: &str, filter: Value) -> Result<u64, DbError> {
        let coll = self.db.collection::<Document>(collection_name(repo_name));
        let res = coll.delete_one(json_to_bson_filter(&filter)).await?;
        Ok(res.deleted_count)
    }

    async fn delete_many(&self, repo_name: &str, filter: Value) -> Result<u64, DbError> {
        let coll = self.db.collection::<Document>(collection_name(repo_name));
        let res = coll.delete_many(json_to_bson_filter(&filter)).await?;
        Ok(res.deleted_count)
    }
}

/// Top-level database facade honoring production fail-closed guarantees (`LocalStore` forbidden in prod).
#[derive(Clone)]
pub struct Database {
    pub backend: Arc<dyn CollectionBackend>,
}

impl Database {
    pub async fn connect(cfg: &RuntimeConfig) -> Result<Self, DbError> {
        let is_prod = cfg.node_env.eq_ignore_ascii_case("production");
        if let Some(uri) = &cfg.mongo_uri {
            let mongo = MongoBackend::connect(uri).await?;
            return Ok(Self {
                backend: Arc::new(mongo),
            });
        }
        if is_prod {
            return Err(DbError::FailClosedLocalStoreInProduction);
        }
        let local = if cfg.node_env == "test" {
            LocalStoreBackend::in_memory()
        } else {
            LocalStoreBackend::open_file(cfg.data_dir.join("zytherion-db.json"))?
        };
        Ok(Self {
            backend: Arc::new(local),
        })
    }

    pub fn in_memory_test() -> Self {
        Self {
            backend: Arc::new(LocalStoreBackend::in_memory()),
        }
    }

    pub fn mode(&self) -> &'static str {
        self.backend.mode()
    }
}
