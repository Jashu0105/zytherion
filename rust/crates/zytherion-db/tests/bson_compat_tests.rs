#![forbid(unsafe_code)]

use bson::{doc, oid::ObjectId};
use serde_json::Value;
use zytherion_agent::AgentSpec;

#[test]
fn test_sanitized_atlas_bson_compatibility() {
    // 1. Current AgentConfiguration record with ObjectId, nested modelConfig & memoryConfig
    let agent_oid = ObjectId::new();
    let org_oid = ObjectId::new();
    let agent_bson = doc! {
        "_id": agent_oid,
        "organizationId": org_oid.to_hex(),
        "slug": "zytherion-core",
        "name": "Zytherion Core",
        "description": "General assistant",
        "systemInstructions": "You are Zytherion Core.",
        "isBuiltIn": true,
        "isEditable": false,
        "enabled": true,
        "modelConfig": {
            "providerKey": "openrouter",
            "modelId": "openai/gpt-4o-mini"
        },
        "memoryConfig": {
            "maxHistoryMessages": 16
        }
    };
    let agent_val: Value = bson::from_document(agent_bson).unwrap();
    assert_eq!(agent_val["_id"]["$oid"].as_str(), Some(agent_oid.to_hex().as_str()));
    let parsed_agent: AgentSpec = serde_json::from_value(agent_val).expect("AgentSpec must deserialize");
    assert_eq!(parsed_agent.slug, "zytherion-core");
    assert_eq!(parsed_agent.max_history_messages, 16);

    // 2. Current CatalogModel record with ObjectId and string foreign keys
    let model_oid = ObjectId::new();
    let model_bson = doc! {
        "_id": model_oid,
        "organizationId": org_oid.to_hex(),
        "providerKey": "openrouter",
        "modelId": "openai/gpt-4o-mini",
        "displayName": "GPT-4o Mini",
        "enabled": true,
        "isDefault": true,
        "capabilities": {
            "tools": true,
            "vision": true
        }
    };
    let model_val: Value = bson::from_document(model_bson).unwrap();
    assert_eq!(model_val["_id"]["$oid"].as_str(), Some(model_oid.to_hex().as_str()));
    assert_eq!(model_val["providerKey"].as_str(), Some("openrouter"));

    // 3. Legacy Conversation with missing organizationId and embedded messages
    let conv_oid = ObjectId::new();
    let user_oid = ObjectId::new();
    let legacy_conv_bson = doc! {
        "_id": conv_oid,
        "userId": user_oid.to_hex(),
        "title": "Legacy Chat",
        "archived": false,
        "messages": [
            { "role": "user", "content": "Hello legacy" },
            { "role": "assistant", "content": "Hello from Atlas" }
        ]
    };
    let conv_val: Value = bson::from_document(legacy_conv_bson).unwrap();
    assert_eq!(conv_val["_id"]["$oid"].as_str(), Some(conv_oid.to_hex().as_str()));
    assert!(conv_val.get("organizationId").is_none());
    assert_eq!(conv_val["messages"].as_array().unwrap().len(), 2);
}
