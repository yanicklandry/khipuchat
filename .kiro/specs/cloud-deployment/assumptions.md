## Keep the existing cloud-deployment spec at init
- Run: mx8llb29dyiy
- Phase: init
- Question: `.kiro/specs/cloud-deployment/` already has spec.json (phase tasks-generated, all three approvals true) plus requirements, design, research and tasks. Should init reset it, create a second spec, or keep it?
- Decision: Keep it as is. No spec file was rewritten and no numbered copy was created; init is treated as already satisfied. Later phases should validate and update the existing documents, not regenerate them from scratch. Observed for them: tasks.md has 0 checked and 31 unchecked boxes and the Dockerfile still uses node:20-alpine, although generated-files.json carries an `implCompletedAt` value with an empty file list, which should not be read as proof of implementation.
- Alternatives: Reinitialize from brief.md, overwriting the approved documents; Create cloud-deployment-2
- Impact: medium
- Reversible: yes
- Status: assumed
