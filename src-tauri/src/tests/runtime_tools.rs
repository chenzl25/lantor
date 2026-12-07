use super::*;

fn config(runtime: &str) -> ProbeConfig {
    ProbeConfig {
        agent_id: Uuid::new_v4(),
        handle: "fixture".into(),
        runtime: runtime.into(),
        working_directory: "/synthetic/workspace".into(),
        environment_variables: String::new(),
        model: String::new(),
        reasoning_effort: String::new(),
    }
}

fn fake(mode: &str) -> Command {
    let mut command = Command::new("/usr/bin/python3");
    command.args(["-u", "-c", r#"
import json,sys,time
mode=sys.argv[1]; polls=0; plugins_loaded=False
for line in sys.stdin:
 m=json.loads(line)
 if mode=='timeout': time.sleep(60)
 claude=m.get('type')=='control_request'
 method=m.get('request',{}).get('subtype') if claude else m.get('method')
 if method=='initialized': continue
 result={}
 if method=='mcp_status':
  polls+=1
  if mode=='error':
   print(json.dumps({'type':'control_response','response':{'request_id':m['request_id'],'subtype':'error','error':'fixture error'}}),flush=True);continue
  result={'mcpServers':[] if polls==1 else [{'name':'docs','status':'pending' if mode=='pending' or polls==2 else 'connected','tools':[{'name':'read','description':'Read a document','inputSchema':{'secret':'never forwarded'}}]}]}
  if mode=='failed': result={'mcpServers':[{'name':'docs','status':'failed','error':'fixture failure'}]}
  if mode=='apps': result={'mcpServers':[{'name':'claude.ai Notion','status':'needs-auth'},{'name':'slack','status':'connected','tools':[{'name':'post','description':'Post a message'}]}]}
 if method=='mcpServerStatus/list':
  if mode=='mcp_error':
   print(json.dumps({'id':m['id'],'error':{'message':'fixture error'}}),flush=True);continue
  notion={'name':'Notion','connector_id':'app_notion','connector_name':'Notion'}
  result={'data':[{'name':'apps','runtimeStatus':None,'authStatus':'oAuth','toolsError':None,'tools':{'find':{'name':'find','description':'Find records','inputSchema':{'type':'object'}}}},
   {'name':'codex_apps','runtimeStatus':None,'authStatus':'bearerToken','toolsError':None,'tools':{t:{'name':t,'description':t,'_meta':{'connector_id':'app_notion','connector_name':'Notion'}} for t in ['search','fetch']}}], 'nextCursor':None}
 if method=='app/installed':
  result={'apps':[{'id':'app_notion','runtimeName':None,'enabled':True,'callable':True},{'id':'app_drafts','runtimeName':'Drafts','enabled':True,'callable':False},{'id':'app_off','runtimeName':'Off','enabled':False,'callable':False}]}
 if method=='plugin/read':
  if mode=='read_error':
   print(json.dumps({'id':m['id'],'error':{'message':'fixture error'}}),flush=True);continue
  result={'plugin':{'apps':[{'id':'app_notion','name':'Notion'}] if m['params']['pluginName']=='installed' else []}}
 if method=='plugin/list':
  if mode=='plugin_error':
   print(json.dumps({'id':m['id'],'error':{'message':'fixture error'}}),flush=True);continue
  plugins_loaded=True
  result={'marketplaces':[{'name':'fixture','plugins':[{'name':'installed','installed':True,'enabled':True},{'name':'not installed','installed':False}]}]}
 if method=='skills/list': result={'data':[{'cwd':m['params']['cwds'][0],'skills':[{'name':'plugin-skill' if plugins_loaded else 'incomplete','description':'A skill','enabled':True}],'errors':[]}]}
 response={'type':'control_response','response':{'request_id':m['request_id'],'subtype':'success','response':result}} if claude else {'id':m['id'],'result':result}
 print(json.dumps(response),flush=True)
"#, mode]);
    command
}

#[tokio::test]
async fn codex_discovers_installed_plugins_before_skills_without_inventing_status() {
    let config = config("codex");
    let mut result = AgentTools::unavailable(&config);
    probe_command(
        &config,
        &mut result,
        fake("ready"),
        Duration::from_secs(2),
        Duration::from_secs(5),
    )
    .await;
    assert_eq!(result.mcp.state, "ready");
    assert_eq!(result.mcp.items[0].status, "unknown");
    assert_eq!(result.plugins.items.len(), 1);
    assert_eq!(result.plugins.items[0].name, "installed");
    assert_eq!(result.skills.items[0].name, "plugin-skill");
    let encoded = serde_json::to_value(&result).unwrap();
    assert_eq!(
        encoded["mcp"]["items"][0]["tools"][0],
        json!({"name":"find","description":"Find records"})
    );
}

#[tokio::test]
async fn claude_waits_through_empty_and_pending_and_preserves_history_on_error() {
    let config = config("claude");
    let mut result = AgentTools::unavailable(&config);
    probe_command(
        &config,
        &mut result,
        fake("ready"),
        Duration::from_millis(300),
        Duration::from_secs(3),
    )
    .await;
    assert_eq!(result.mcp.items[0].status, "connected");
    assert_eq!(result.mcp.items[0].tools[0].name, "read");
    result.plugins = Inventory::ready(vec![PluginSummary {
        name: "from history".into(),
        description: String::new(),
        builtin: false,
        enabled: true,
        apps: Vec::new(),
    }]);
    probe_command(
        &config,
        &mut result,
        fake("error"),
        Duration::from_secs(1),
        Duration::from_secs(3),
    )
    .await;
    assert_eq!(result.mcp.state, "unavailable");
    assert_eq!(result.plugins.items[0].name, "from history");
}

#[tokio::test]
async fn pending_is_unconfirmed_and_missing_cli_or_timeout_are_unavailable() {
    let config = config("claude");
    let mut result = AgentTools::unavailable(&config);
    probe_command(
        &config,
        &mut result,
        fake("pending"),
        Duration::from_millis(100),
        Duration::from_secs(2),
    )
    .await;
    assert_eq!(result.mcp.state, "unconfirmed");
    result = AgentTools::unavailable(&config);
    probe_command(
        &config,
        &mut result,
        Command::new("/nonexistent/lantor-cli"),
        Duration::from_millis(100),
        Duration::from_secs(2),
    )
    .await;
    assert_eq!(result.mcp.state, "unavailable");
    probe_command(
        &config,
        &mut result,
        fake("timeout"),
        Duration::from_millis(100),
        Duration::from_secs(2),
    )
    .await;
    assert_eq!(result.mcp.state, "unavailable");
}

#[tokio::test]
async fn one_codex_section_error_does_not_hide_other_sections() {
    let config = config("codex");
    let mut result = AgentTools::unavailable(&config);
    probe_command(
        &config,
        &mut result,
        fake("mcp_error"),
        Duration::from_secs(1),
        Duration::from_secs(3),
    )
    .await;
    assert_eq!(result.mcp.state, "unavailable");
    assert_eq!(result.plugins.items[0].name, "installed");
    assert_eq!(result.skills.items[0].name, "plugin-skill");
}

fn app<'a>(result: &'a AgentTools, name: &str) -> &'a AppSummary {
    result
        .apps
        .items
        .iter()
        .find(|app| app.name == name)
        .unwrap_or_else(|| panic!("{name} is listed"))
}

#[tokio::test]
async fn codex_apps_carry_status_tool_counts_and_their_plugin() {
    let config = config("codex");
    let mut result = AgentTools::unavailable(&config);
    probe_command(
        &config,
        &mut result,
        fake("ready"),
        Duration::from_secs(2),
        Duration::from_secs(5),
    )
    .await;
    assert_eq!(result.apps.state, "ready");
    let notion = app(&result, "Notion");
    assert_eq!(
        (notion.status, notion.source, notion.tool_count),
        ("connected", "chatgpt_app", 2)
    );
    assert_eq!(notion.plugin.as_deref(), Some("installed"));
    assert_eq!(result.plugins.items[0].apps, vec!["Notion".to_owned()]);
    assert_eq!(app(&result, "Drafts").status, "needs_setup");
    assert_eq!(app(&result, "Off").status, "disabled");
}

#[tokio::test]
async fn codex_apps_survive_failed_plugin_details() {
    let config = config("codex");
    let mut result = AgentTools::unavailable(&config);
    probe_command(
        &config,
        &mut result,
        fake("read_error"),
        Duration::from_secs(2),
        Duration::from_secs(5),
    )
    .await;
    assert_eq!(result.plugins.state, "ready");
    assert!(result.plugins.items[0].apps.is_empty());
    let notion = app(&result, "Notion");
    assert_eq!((notion.status, notion.tool_count), ("connected", 2));
    assert_eq!(notion.plugin, None);
    assert_eq!(result.skills.items[0].name, "plugin-skill");
}

#[tokio::test]
async fn claude_apps_come_from_connectors_and_mcp_servers() {
    let config = config("claude");
    let mut result = AgentTools::unavailable(&config);
    probe_command(
        &config,
        &mut result,
        fake("apps"),
        Duration::from_secs(1),
        Duration::from_secs(3),
    )
    .await;
    assert_eq!(result.apps.state, "ready");
    let notion = app(&result, "Notion");
    assert_eq!(
        (notion.status, notion.source),
        ("login_required", "claude_connector")
    );
    let slack = app(&result, "slack");
    assert_eq!(
        (slack.status, slack.source, slack.tool_count),
        ("connected", "mcp_server", 1)
    );
}

#[tokio::test]
async fn claude_server_error_reaches_the_inventory() {
    let config = config("claude");
    let mut result = AgentTools::unavailable(&config);
    probe_command(
        &config,
        &mut result,
        fake("failed"),
        Duration::from_secs(1),
        Duration::from_secs(3),
    )
    .await;
    assert_eq!(result.mcp.state, "ready");
    assert_eq!(result.mcp.items[0].status, "failed");
    assert_eq!(
        result.mcp.items[0].tools_error.as_deref(),
        Some("fixture failure")
    );
}

#[tokio::test]
async fn skills_are_unconfirmed_when_plugin_listing_fails() {
    let config = config("codex");
    let mut result = AgentTools::unavailable(&config);
    probe_command(
        &config,
        &mut result,
        fake("plugin_error"),
        Duration::from_secs(1),
        Duration::from_secs(3),
    )
    .await;
    assert_eq!(result.plugins.state, "unavailable");
    assert_eq!(result.skills.state, "unconfirmed");
    assert_eq!(result.skills.items[0].name, "incomplete");
}

#[tokio::test]
async fn dropping_a_probe_kills_its_child_process() {
    let process = ProbeProcess::start(fake("timeout"), Duration::from_millis(100)).unwrap();
    let pid = process.pid.unwrap();
    drop(process);
    let status = std::process::Command::new("/bin/kill")
        .args(["-0", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    // The process may be a zombie until Tokio reaps it, but it cannot run.
    if status.success() {
        let stat = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "stat="])
            .output()
            .unwrap();
        assert!(
            String::from_utf8_lossy(&stat.stdout)
                .trim()
                .starts_with('Z')
                || stat.stdout.is_empty()
        );
    }
}

#[tokio::test]
async fn probe_cleanup_also_stops_descendants_in_its_group() {
    for drop_early in [false, true] {
        let mut command = Command::new("/usr/bin/python3");
        command.args(["-u","-c","import subprocess,json,sys; p=subprocess.Popen(['/bin/sleep','60']); print(json.dumps({'pid':p.pid}),flush=True); sys.stdin.read()"]);
        let mut process = ProbeProcess::start(command, Duration::from_secs(1)).unwrap();
        let line = timeout(Duration::from_secs(2), process.lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let value: Value = serde_json::from_str(&line).unwrap();
        let pid = value["pid"].as_u64().unwrap();
        if drop_early {
            drop(process);
        } else {
            process.close().await;
        }
        let stat = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "stat="])
            .output()
            .unwrap();
        let status = String::from_utf8_lossy(&stat.stdout);
        assert!(
            status.trim().is_empty() || status.trim().starts_with('Z'),
            "descendant must not run: {status}"
        );
    }
}

#[tokio::test]
async fn antigravity_discovers_plugins_mcp_and_skills_without_inventing_status() {
    let root = std::env::temp_dir().join(format!("lantor-agy-tools-{}", Uuid::new_v4()));
    let home = root.join("home");
    let workspace = root.join("repo").join("subdir");
    std::fs::create_dir_all(root.join("repo").join(".git")).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();

    // Global MCP config (enabled + disabled + secret env that must not leak)
    let global_cfg = home.join(".gemini").join("config");
    std::fs::create_dir_all(&global_cfg).unwrap();
    std::fs::write(
        global_cfg.join("mcp_config.json"),
        r#"{"mcpServers":{"Notion":{"command":"npx","env":{"SECRET":"never"}},"OffServer":{"url":"https://example.invalid/mcp","disabled":true}}}"#,
    )
    .unwrap();

    // Workspace skill overrides global skill; built-in skill uses YAML block scalar description.
    let ws_skill = workspace.join(".agents").join("skills").join("deploy");
    std::fs::create_dir_all(&ws_skill).unwrap();
    std::fs::write(
        ws_skill.join("SKILL.md"),
        "---\nname: deploy\ndescription: Workspace deploy workflow\n---\n",
    )
    .unwrap();

    let global_skill = global_cfg.join("skills").join("deploy");
    std::fs::create_dir_all(&global_skill).unwrap();
    std::fs::write(
        global_skill.join("SKILL.md"),
        "---\nname: deploy\ndescription: Global fallback\n---\n",
    )
    .unwrap();

    let builtin_skill = home
        .join(".gemini")
        .join("antigravity-cli")
        .join("builtin")
        .join("skills")
        .join("agy-guide");
    std::fs::create_dir_all(&builtin_skill).unwrap();
    std::fs::write(
        builtin_skill.join("SKILL.md"),
        "---\nname: agy-guide\ndescription: >-\n  First line of guide\n  and second line.\n---\n",
    )
    .unwrap();

    // Plugin discovered via fake `agy plugin list --json` carrying its own MCP server and skill.
    let plugin_dir = root.join("plugins").join("slack-kit");
    std::fs::create_dir_all(plugin_dir.join("skills").join("slack-triage")).unwrap();
    std::fs::write(
        plugin_dir.join("mcp_config.json"),
        r#"{"mcpServers":{"Slack":{"url":"https://slack.example.invalid/mcp"}}}"#,
    )
    .unwrap();
    std::fs::write(
        plugin_dir
            .join("skills")
            .join("slack-triage")
            .join("SKILL.md"),
        "---\nname: slack-triage\ndescription: \"Triage channel updates\"\n---\n",
    )
    .unwrap();

    let fake_agy = root.join("fake-agy");
    std::fs::write(
        &fake_agy,
        format!(
            "#!/bin/sh\nprintf '%s\\n' '[{{\"name\":\"slack-kit\",\"description\":\"Slack bundle\",\"enabled\":true,\"path\":\"{}\"}}]' \n",
            plugin_dir.display()
        ),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let mut cfg = config("antigravity");
    cfg.working_directory = workspace.to_string_lossy().into_owned();
    let mut result = AgentTools::unavailable(&cfg);
    probe_antigravity_in(&cfg, &mut result, Some(&home), &fake_agy.to_string_lossy()).await;

    assert_eq!(result.apps.state, "ready");
    assert_eq!(result.plugins.state, "ready");
    assert_eq!(result.plugins.items.len(), 1);
    assert_eq!(result.plugins.items[0].name, "slack-kit");
    assert_eq!(result.mcp.state, "ready");
    let mcp_names: Vec<(&str, &str)> = result
        .mcp
        .items
        .iter()
        .map(|s| (s.name.as_str(), s.status.as_str()))
        .collect();
    assert_eq!(
        mcp_names,
        vec![
            ("Notion", "unknown"),
            ("OffServer", "disabled"),
            ("Slack", "unknown"),
        ]
    );
    assert_eq!(result.skills.state, "ready");
    let skills: Vec<(&str, &str)> = result
        .skills
        .items
        .iter()
        .map(|s| (s.name.as_str(), s.description.as_str()))
        .collect();
    assert_eq!(
        skills,
        vec![
            ("agy-guide", "First line of guide and second line."),
            ("deploy", "Workspace deploy workflow"),
            ("slack-triage", "Triage channel updates"),
        ]
    );
    let encoded = serde_json::to_string(&result).unwrap();
    assert!(
        !encoded.contains("never"),
        "MCP credentials must never be forwarded"
    );

    // Malformed MCP config marks MCP unavailable without hiding skills or plugins.
    std::fs::write(global_cfg.join("mcp_config.json"), "{invalid json").unwrap();
    let mut bad_mcp = AgentTools::unavailable(&cfg);
    probe_antigravity_in(&cfg, &mut bad_mcp, Some(&home), &fake_agy.to_string_lossy()).await;
    assert_eq!(bad_mcp.mcp.state, "unavailable");
    assert_eq!(bad_mcp.skills.state, "ready");
    assert_eq!(bad_mcp.skills.items.len(), 3);

    let _ = std::fs::remove_dir_all(root);
}
