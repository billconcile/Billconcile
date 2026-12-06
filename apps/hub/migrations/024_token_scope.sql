-- Read-only API tokens (review R1): "read" tokens read runs, findings, causes and exposure (dashboards, the MCP
-- server); only "write" tokens upload reports, failures and evidence packs. Existing tokens keep uploading.
alter table api_tokens add column scope text not null default 'write' check (scope in ('read', 'write'));
