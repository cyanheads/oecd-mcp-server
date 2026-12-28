# oecd-mcp-server - Directory Structure

Generated on: 2026-12-28 17:10:12

```text
oecd-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── oecd-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   ├── definitions/
│   │   │   └── index.ts
│   │   ├── resources/
│   │   │   ├── definitions/
│   │   │   │   └── dataflow.resource.ts
│   │   │   └── index.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── dataframe-describe.tool.ts
│   │       │   ├── dataframe-drop.tool.ts
│   │       │   ├── dataframe-query.tool.ts
│   │       │   ├── get-dataset-info.tool.ts
│   │       │   ├── get-dimension-values.tool.ts
│   │       │   ├── get-methodology.tool.ts
│   │       │   ├── list-agencies.tool.ts
│   │       │   ├── query-dataset.tool.ts
│   │       │   └── search-datasets.tool.ts
│   │       └── index.ts
│   ├── services/
│   │   ├── canvas-accessor/
│   │   │   └── canvas-accessor.ts
│   │   ├── oecd-data/
│   │   │   ├── oecd-data-service.ts
│   │   │   └── types.ts
│   │   ├── oecd-http/
│   │   │   ├── external-service-root.ts
│   │   │   ├── oecd-http.ts
│   │   │   └── upstream-budget.ts
│   │   └── oecd-structure/
│   │       ├── availability.ts
│   │       ├── dataflow-description.ts
│   │       ├── dataflow-version.ts
│   │       ├── methodology.ts
│   │       ├── oecd-structure-service.ts
│   │       ├── response-cache.ts
│   │       └── types.ts
│   ├── utils/
│   │   ├── code-span.ts
│   │   ├── count-limit.ts
│   │   ├── fold-text.ts
│   │   ├── format-dataflow-description.ts
│   │   ├── format-table.ts
│   │   └── word-start-text.ts
│   └── index.ts
├── tests/
│   ├── helpers/
│   │   ├── body-stub.ts
│   │   ├── error-contract.ts
│   │   ├── oecd-response.ts
│   │   └── scripted-fetch.ts
│   ├── prompts/
│   ├── resources/
│   │   └── dataflow.resource.test.ts
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   ├── oecd-data/
│   │   │   └── oecd-data-service.test.ts
│   │   ├── oecd-http/
│   │   │   ├── external-service-root.test.ts
│   │   │   ├── oecd-http.test.ts
│   │   │   └── upstream-budget.test.ts
│   │   └── oecd-structure/
│   │       ├── availability.test.ts
│   │       ├── description-blocks.test.ts
│   │       ├── methodology.test.ts
│   │       ├── oecd-structure-service.test.ts
│   │       └── response-cache.test.ts
│   ├── tools/
│   │   ├── dataframe-describe.tool.test.ts
│   │   ├── dataframe-drop.tool.test.ts
│   │   ├── dataframe-query.tool.test.ts
│   │   ├── get-dataset-info.tool.test.ts
│   │   ├── get-dimension-values.tool.test.ts
│   │   ├── get-methodology.tool.test.ts
│   │   ├── list-agencies.tool.test.ts
│   │   ├── markdown-formatting.test.ts
│   │   ├── query-dataset-canvas.test.ts
│   │   ├── query-dataset.tool.test.ts
│   │   └── search-datasets.tool.test.ts
│   ├── utils/
│   │   ├── code-span.test.ts
│   │   ├── count-limit.test.ts
│   │   └── word-start-text.test.ts
│   ├── error-contract-coherence.test.ts
│   ├── startup.test.ts
│   └── tool-input-strictness.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
