#![forbid(unsafe_code)]

use zytherion_kernel::Context;
use zytherion_subagent::{
    validate_delegation_depth, ActivationPool, AgentTeamRegistry, JobRegistry, JobStatus,
    SubagentError, TeamTaskStatus, WorkflowOrchestrator, WorkflowStage,
};

#[tokio::test]
async fn test_subagent_depth_pool_team_jobs_and_workflow() {
    assert_eq!(validate_delegation_depth(0, 1).unwrap(), 1);
    assert_eq!(validate_delegation_depth(1, 2).unwrap(), 2);
    assert!(matches!(
        validate_delegation_depth(1, 1),
        Err(SubagentError::NonMonotoneDepth { .. })
    ));
    assert!(matches!(
        validate_delegation_depth(2, 3),
        Err(SubagentError::DepthExceeded { .. })
    ));

    let pool = ActivationPool::new();
    let g1 = pool.try_acquire_child_lock("s1").await.unwrap();
    assert!(matches!(
        pool.try_acquire_child_lock("s1").await,
        Err(SubagentError::ChildLockBusy(_))
    ));
    drop(g1);
    assert!(pool.try_acquire_child_lock("s1").await.is_ok());

    let ctx = Context::root();
    let team = AgentTeamRegistry::new();
    team.join(&ctx, "researcher");
    team.add_task(&ctx, "t1", "Audit API", Some("researcher".into()));
    let updated = team
        .update_task(&ctx, "t1", TeamTaskStatus::Completed, "Verified")
        .unwrap();
    assert_eq!(updated.status, TeamTaskStatus::Completed);
    team.send_message(&ctx, "lead", "researcher", "Proceed");
    let msgs = team.drain_inbox(&ctx, "researcher");
    assert_eq!(msgs.len(), 1);

    let jobs = JobRegistry::new();
    let jid = jobs.register(&ctx, "s1", "indexer");
    jobs.append_output(&jid, b"chunk-1\n").unwrap();
    assert_eq!(jobs.read_unread(&jid, "s1").unwrap(), "chunk-1\n");
    jobs.settle(&ctx, &jid, JobStatus::Succeeded).unwrap();

    let order = WorkflowOrchestrator::topological_order(&[
        WorkflowStage {
            id: "b".into(),
            description: "Analyze".into(),
            specialist_slug: "zytherion-analyst".into(),
            depends_on: vec!["a".into()],
        },
        WorkflowStage {
            id: "a".into(),
            description: "Gather".into(),
            specialist_slug: "zytherion-research".into(),
            depends_on: vec![],
        },
    ])
    .unwrap();
    assert_eq!(order.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), vec!["a", "b"]);
}
