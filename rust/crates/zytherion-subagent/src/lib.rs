#![forbid(unsafe_code)]

//! DeepSeek Harness Subagent Activation Pool & ChildLock, monotone delegation depth guard,
//! Multi-Agent Team board (`team/*`), Background Jobs ring buffer (`ctx.jobs`),
//! Schedule & Plan state, and Programmatic Tool-Calling Workflow DAG orchestrator.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Arc, RwLock};
use thiserror::Error;
use tokio::sync::Mutex;
use uuid::Uuid;
use zytherion_kernel::Context;

pub const MAX_DELEGATION_DEPTH: u32 = 2;
pub const JOB_RING_CAPACITY_BYTES: usize = 65_536;

#[derive(Debug, Error)]
pub enum SubagentError {
    #[error("delegation depth exceeded ({depth} > max {MAX_DELEGATION_DEPTH})")]
    DepthExceeded { depth: u32 },

    #[error("monotone delegation depth violation: child depth {child} <= parent {parent}")]
    NonMonotoneDepth { parent: u32, child: u32 },

    #[error("child lock busy for session '{0}'")]
    ChildLockBusy(String),

    #[error("agent team task '{0}' not found")]
    TaskNotFound(String),

    #[error("job '{0}' not found")]
    JobNotFound(String),

    #[error("workflow error: {0}")]
    WorkflowError(String),
}

/// Validates strictly increasing `delegationDepth` and caps nested `delegate_specialist` calls.
pub fn validate_delegation_depth(
    parent_depth: u32,
    requested_child_depth: u32,
) -> Result<u32, SubagentError> {
    if requested_child_depth <= parent_depth {
        return Err(SubagentError::NonMonotoneDepth {
            parent: parent_depth,
            child: requested_child_depth,
        });
    }
    if requested_child_depth > MAX_DELEGATION_DEPTH {
        return Err(SubagentError::DepthExceeded {
            depth: requested_child_depth,
        });
    }
    Ok(requested_child_depth)
}

/// Prevents concurrent overlapping subagent activations mutating the same parent session.
#[derive(Clone, Default)]
pub struct ActivationPool {
    locks: Arc<RwLock<HashMap<String, Arc<Mutex<()>>>>>,
}

impl ActivationPool {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn try_acquire_child_lock(
        &self,
        session_id: &str,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>, SubagentError> {
        let lock = {
            let mut g = self.locks.write().unwrap();
            g.entry(session_id.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        lock.try_lock_owned()
            .map_err(|_| SubagentError::ChildLockBusy(session_id.to_string()))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TeamTaskStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTask {
    pub id: String,
    pub title: String,
    pub assigned_to: Option<String>,
    pub status: TeamTaskStatus,
    pub notes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMessage {
    pub id: String,
    pub from: String,
    pub to: String,
    pub body: String,
    pub timestamp_ms: i64,
    pub delivered: bool,
}

/// Agent Team coordination service (`packages/team`).
#[derive(Clone, Default)]
pub struct AgentTeamRegistry {
    inner: Arc<RwLock<TeamState>>,
}

#[derive(Default)]
struct TeamState {
    members: Vec<String>,
    tasks: BTreeMap<String, TeamTask>,
    mailboxes: HashMap<String, VecDeque<TeamMessage>>,
}

impl AgentTeamRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn join(&self, ctx: &Context, member_id: impl Into<String>) {
        let mid = member_id.into();
        {
            let mut g = self.inner.write().unwrap();
            if !g.members.contains(&mid) {
                g.members.push(mid.clone());
            }
        }
        ctx.events().emit(
            "team/member",
            json!({ "member": mid, "action": "join" }),
            Some(ctx),
            None,
        );
    }

    pub fn add_task(
        &self,
        ctx: &Context,
        id: impl Into<String>,
        title: impl Into<String>,
        assigned_to: Option<String>,
    ) {
        let id = id.into();
        let task = TeamTask {
            id: id.clone(),
            title: title.into(),
            assigned_to,
            status: TeamTaskStatus::Pending,
            notes: String::new(),
        };
        self.inner.write().unwrap().tasks.insert(id, task.clone());
        ctx.events()
            .emit("team/task", json!({ "task": task }), Some(ctx), None);
    }

    pub fn update_task(
        &self,
        ctx: &Context,
        id: &str,
        status: TeamTaskStatus,
        notes: impl Into<String>,
    ) -> Result<TeamTask, SubagentError> {
        let updated = {
            let mut g = self.inner.write().unwrap();
            let t = g
                .tasks
                .get_mut(id)
                .ok_or_else(|| SubagentError::TaskNotFound(id.into()))?;
            t.status = status;
            t.notes = notes.into();
            t.clone()
        };
        ctx.events()
            .emit("team/task", json!({ "task": updated }), Some(ctx), None);
        Ok(updated)
    }

    pub fn send_message(&self, ctx: &Context, from: &str, to: &str, body: &str) -> TeamMessage {
        let msg = TeamMessage {
            id: Uuid::new_v4().to_string(),
            from: from.into(),
            to: to.into(),
            body: body.into(),
            timestamp_ms: Utc::now().timestamp_millis(),
            delivered: false,
        };
        self.inner
            .write()
            .unwrap()
            .mailboxes
            .entry(to.into())
            .or_default()
            .push_back(msg.clone());
        ctx.events().emit(
            "team/message/queued",
            json!({ "message": msg }),
            Some(ctx),
            None,
        );
        msg
    }

    pub fn drain_inbox(&self, ctx: &Context, recipient: &str) -> Vec<TeamMessage> {
        let mut out = Vec::new();
        {
            let mut g = self.inner.write().unwrap();
            if let Some(q) = g.mailboxes.get_mut(recipient) {
                while let Some(mut m) = q.pop_front() {
                    m.delivered = true;
                    out.push(m);
                }
            }
        }
        for m in &out {
            ctx.events().emit(
                "team/message/delivered",
                json!({ "message": m }),
                Some(ctx),
                None,
            );
        }
        out
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone)]
pub struct JobRecord {
    pub id: String,
    pub owner_session_id: String,
    pub label: String,
    pub status: JobStatus,
    ring: VecDeque<u8>,
    pub dropped_bytes: usize,
    pub read_cursor: usize,
}

/// Bounded output-ring background job manager (`packages/jobs` + `jobs-local`).
#[derive(Clone, Default)]
pub struct JobRegistry {
    inner: Arc<RwLock<HashMap<String, JobRecord>>>,
}

impl JobRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, ctx: &Context, owner_session: &str, label: &str) -> String {
        let id = format!("job_{}", Uuid::new_v4().simple());
        let rec = JobRecord {
            id: id.clone(),
            owner_session_id: owner_session.into(),
            label: label.into(),
            status: JobStatus::Running,
            ring: VecDeque::new(),
            dropped_bytes: 0,
            read_cursor: 0,
        };
        self.inner.write().unwrap().insert(id.clone(), rec);
        ctx.events().emit(
            "job/registered",
            json!({ "jobId": id, "label": label }),
            Some(ctx),
            None,
        );
        id
    }

    pub fn append_output(&self, job_id: &str, bytes: &[u8]) -> Result<(), SubagentError> {
        let mut g = self.inner.write().unwrap();
        let rec = g
            .get_mut(job_id)
            .ok_or_else(|| SubagentError::JobNotFound(job_id.into()))?;
        for &b in bytes {
            if rec.ring.len() >= JOB_RING_CAPACITY_BYTES {
                rec.ring.pop_front();
                rec.dropped_bytes += 1;
            }
            rec.ring.push_back(b);
        }
        Ok(())
    }

    pub fn read_unread(&self, job_id: &str, owner_session: &str) -> Result<String, SubagentError> {
        let mut g = self.inner.write().unwrap();
        let rec = g
            .get_mut(job_id)
            .ok_or_else(|| SubagentError::JobNotFound(job_id.into()))?;
        if rec.owner_session_id != owner_session {
            return Err(SubagentError::JobNotFound(job_id.into()));
        }
        let abs_start = rec.dropped_bytes;
        let offset_in_ring = rec.read_cursor.saturating_sub(abs_start);
        let bytes: Vec<u8> = rec.ring.iter().skip(offset_in_ring).copied().collect();
        rec.read_cursor = abs_start + rec.ring.len();
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    pub fn settle(
        &self,
        ctx: &Context,
        job_id: &str,
        status: JobStatus,
    ) -> Result<(), SubagentError> {
        {
            let mut g = self.inner.write().unwrap();
            let rec = g
                .get_mut(job_id)
                .ok_or_else(|| SubagentError::JobNotFound(job_id.into()))?;
            if rec.status == JobStatus::Running {
                rec.status = status;
            }
        }
        ctx.events().emit(
            "job/settled",
            json!({ "jobId": job_id, "status": status }),
            Some(ctx),
            None,
        );
        Ok(())
    }
}

/// Workflow DAG stage for deterministic orchestration (`workflow-ptc` parity).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowStage {
    pub id: String,
    pub description: String,
    pub specialist_slug: String,
    pub depends_on: Vec<String>,
}

/// Topological validator + progress event emitter for programmatic agent workflows.
pub struct WorkflowOrchestrator;

impl WorkflowOrchestrator {
    pub fn topological_order(
        stages: &[WorkflowStage],
    ) -> Result<Vec<WorkflowStage>, SubagentError> {
        let by_id: HashMap<&str, &WorkflowStage> =
            stages.iter().map(|s| (s.id.as_str(), s)).collect();
        let mut indegree: HashMap<&str, usize> = HashMap::new();
        let mut dependents: HashMap<&str, Vec<&str>> = HashMap::new();

        for s in stages {
            indegree.entry(s.id.as_str()).or_insert(0);
            for dep in &s.depends_on {
                if !by_id.contains_key(dep.as_str()) {
                    return Err(SubagentError::WorkflowError(format!(
                        "unknown dependency '{dep}'"
                    )));
                }
                *indegree.entry(s.id.as_str()).or_insert(0) += 1;
                dependents
                    .entry(dep.as_str())
                    .or_default()
                    .push(s.id.as_str());
            }
        }

        let mut queue: VecDeque<&str> = indegree
            .iter()
            .filter_map(|(&id, &deg)| (deg == 0).then_some(id))
            .collect();
        let mut order = Vec::with_capacity(stages.len());

        while let Some(id) = queue.pop_front() {
            order.push(by_id[id].clone());
            if let Some(children) = dependents.get(id) {
                for &child in children {
                    let deg = indegree.get_mut(child).unwrap();
                    *deg -= 1;
                    if *deg == 0 {
                        queue.push_back(child);
                    }
                }
            }
        }

        if order.len() != stages.len() {
            return Err(SubagentError::WorkflowError(
                "cycle detected in workflow stages".into(),
            ));
        }
        Ok(order)
    }
}
