#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::KernelError;

/// One plugin declaration row in a `cordis.patch.yml` / `BundleLayer`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PatchRow {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub disabled: Option<Value>,
    #[serde(default)]
    pub config: Option<Value>,
    #[serde(default)]
    pub isolate: Option<Vec<String>>,
}

/// Patch operations matching `packages/bundle/*/*.patch.yml` (`insert`, `patch`, `remove`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum PatchOp {
    Insert { insert: Vec<PatchRow> },
    Patch { patch: Vec<PatchRow> },
    Remove { remove: Vec<String> },
}

/// Declarative bundle manifest metadata (`package.json` `dsh.bundle` / `dsh.profile`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BundleManifest {
    pub id: String,
    pub description: Option<String>,
    pub license: Option<String>,
    pub patches: Vec<BundleLayer>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BundleLayer {
    pub layer_name: String,
    pub operations: Vec<PatchOp>,
}

/// Final resolved plugin row ready to be mounted by `app-boot`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ResolvedPluginRow {
    pub id: String,
    pub name: String,
    pub disabled: bool,
    pub config: Value,
    pub isolate: Vec<String>,
    pub source_layer: String,
}

/// Evaluates ordered bundle/profile layers + user `cordis.patch.yml` + `--patch` overlays.
///
/// Mirrors DeepSeek Harness composition semantics:
/// - Last write wins per `id` (`patch` replaces whole `config`, does not deep-merge).
/// - `preset` inserts/patches rows inside its `config.plugins`.
#[derive(Debug, Default)]
pub struct ProfileComposition {
    pub ordered_ids: Vec<String>,
    pub rows: BTreeMap<String, ResolvedPluginRow>,
}

impl ProfileComposition {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn parse_yaml_ops(yaml_str: &str) -> Result<Vec<PatchOp>, KernelError> {
        serde_yaml::from_str::<Vec<PatchOp>>(yaml_str)
            .map_err(|e| KernelError::InvalidPatch(e.to_string()))
    }

    pub fn apply_layer(&mut self, layer: &BundleLayer) -> Result<(), KernelError> {
        for op in &layer.operations {
            match op {
                PatchOp::Insert { insert } => {
                    for row in insert {
                        self.upsert_row(row, &layer.layer_name);
                    }
                }
                PatchOp::Patch { patch } => {
                    for row in patch {
                        self.upsert_row(row, &layer.layer_name);
                    }
                }
                PatchOp::Remove { remove } => {
                    for id in remove {
                        self.rows.remove(id);
                        self.ordered_ids.retain(|x| x != id);
                    }
                }
            }
        }
        Ok(())
    }

    fn upsert_row(&mut self, row: &PatchRow, source_layer: &str) {
        if !self.rows.contains_key(&row.id) {
            self.ordered_ids.push(row.id.clone());
        }
        let disabled = match &row.disabled {
            Some(Value::Bool(b)) => *b,
            _ => false,
        };
        self.rows.insert(
            row.id.clone(),
            ResolvedPluginRow {
                id: row.id.clone(),
                name: row.name.clone(),
                disabled,
                config: row.config.clone().unwrap_or(Value::Null),
                isolate: row.isolate.clone().unwrap_or_default(),
                source_layer: source_layer.to_string(),
            },
        );
    }

    /// Return resolved active (non-disabled) plugin rows in composition order.
    pub fn active_rows(&self) -> Vec<&ResolvedPluginRow> {
        self.ordered_ids
            .iter()
            .filter_map(|id| self.rows.get(id))
            .filter(|r| !r.disabled)
            .collect()
    }
}
