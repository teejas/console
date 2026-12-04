# Cloud executor POC

Implementation only: this change makes no AWS calls, deploys nothing, builds no
container and uses no paid model. Use a throwaway public GitHub repository with
no credentials or private data. The public-network POC is not the
production cloud design. The existing laptop executor remains available.

## Ownership and prerequisites

IAM is provisioned separately through your own reviewed IaC. This includes
the execution role, invoke-only permission set, dedicated Identity Center user,
account assignment and their teardown. These helpers produce no IAM policy JSON
or IAM commands. Supply the approved execution-role ARN through configuration.
Before deployment, the infra owner must record read-only verification that the
dedicated user `<AUTOMATION_USER>` has **exactly one account assignment**, to account
`<EXECUTION_ACCOUNT_ID>` with `<INVOKE_PERMISSION_SET>`, and **zero group memberships**,
including default groups. Check identity-provider requirements, MFA, session
lifetimes, resource ownership and model access before deployment. A cached SSO token can access every assignment held by its user.

Use only the configured invoke SSO identity; do not substitute a broader login. CloudConfig supplies the account ID, region, profile, expected SSO username,
permission-set name and blocked repository owners; deployment reads it from the
`cloud` object in its config. Profile names are configuration, not credentials.
Use the deployment profile only for manual non-IAM setup and teardown.
No keys, access tokens, credential_process or source_profile are accepted in the
cloud invocation config. This is a sync POC: use `timeout_s <= 3300` (55 minutes).

## Manual setup

1. Provision IAM separately through your own reviewed IaC and verify the assignment/group
   evidence above. Enable the pinned Sonnet profile in Bedrock, if needed.
2. On the laptop, copy `cloud-worker/config.example.json` outside the repository.
   Set the approved execution-role ARN, admin profile, public fixture repo and a
   real budget notification email. Review the printed commands:

   ```sh
   python3 cloud-worker/deploy.py --config /absolute/private/deploy.json --dry-run
   ```

   The helper **only prints**; there is no `--apply` mode. Run each reviewed
   non-IAM command: ECR, Docker ARM64 build/push, $50 budget with
   50/80/100-percent email alerts, runtime creation and READY polling. Budget
   alerts do not halt spend. Keep the returned runtime ARN/ID and any workload
   identity name. Docker build and AgentCore/MMDS behavior remain unverified.
3. On the Mini, configure a dedicated SSO-session profile for `<AUTOMATION_USER>`, with
   only account `<EXECUTION_ACCOUNT_ID>` / role `<INVOKE_PERMISSION_SET>`. After the reviewed IAM configuration
   scopes invocation to the deployed runtime, log in:

   ```sh
   aws sso login --profile <INVOKE_SSO_PROFILE> --use-device-code
   ```

   Approve the device code in a **private window or dedicated browser profile
   signed in only as <AUTOMATION_USER>**, not a browser signed in as another identity. Immediately run
   the post-login check using a private cloud config and a run dir outside Git:

   ```sh
   cd /absolute/private/run-dir
   uv run --no-project --no-config --with boto3==1.44.18 --with-requirements /absolute/console/executors/requirements.txt /absolute/console/executors/cloud_invoke.py --config /absolute/private/cloud.json --out /absolute/private/run-dir --verify-identity
   ```

   This checks STS caller `AWSReservedSSO_<INVOKE_PERMISSION_SET>_*/<AUTOMATION_USER>`,
   the one account, and the one SSO role (including pagination). An identity or scope mismatch runs
   `aws sso logout`, removes that profile's cached SSO token, and prints only `INVOKE_FAILED`; inspect the private
   `invoke.stderr`, clear any remaining Mini SSO cache and correct the login.
   Network errors, throttling and expired logins do not trigger logout or cache
   deletion. Verify group membership through your reviewed IAM provisioning;
   this client checks only its configured identity and effective account/role scope.
4. Set `executors/cloud.example.json` values in a private config, then construct
   `CloudTransport(config)` and pass it as `cloud=` to `ExecutorRouter`. Each
   invocation repeats the identity check. Its local `hc` viewer runs the pinned
   isolated uv command outside all Git checkouts; no laptop hop is involved.
   A fixture task uses model `claude-sonnet-5-5`, a pinned 40-hex base SHA and
   `exec/<run_id>`. The container always selects Bedrock profile
   `us.anthropic.claude-sonnet-5-5`, including both background model settings. Viewer events carry a locally assigned
   integer `seq`; overlapping `hc read` windows do not replay earlier events.
5. First fixture: add `slugify(text)` to `src/util.py` and two unit tests in
   `tests/test_util.py`; modify no other files. Follow the safe enum/count stream.
   Collect the artifacts; the patch hash and byte caps are verified, then the
   existing Mini quarantine and trufflehog gate run. The no-tools summary reader
   is deterministic and does not interpret worker prose: tests remain
   `not_verified`, file changes are inspected in the quarantine. Only its fixed
   schema reaches the handoff `report.md`; raw prose remains private in the run
   dir. Review changes and run tests before any manual merge/push.
6. Check CloudWatch `/aws/bedrock-agentcore/runtimes/<id>-DEFAULT` for invocation
   evidence. Record cold start, wall time, token usage, estimated cost vs. Cost
   Explorer and vCPU-s/GB-s. Invocation always stops its session in `finally`;
   cancel additionally uses a direct local StopRuntimeSession fallback.

## Teardown and verification

Print the non-IAM teardown, then run the reviewed commands on the laptop:

```sh
python3 cloud-worker/teardown.py --config /absolute/private/deploy.json --runtime-id DEPLOYED_ID --dry-run
```

Delete the runtime, recorded workload identity if created, ECR repo, log group
and local image; keep the budget alarm. Remove IAM/user/assignment changes only
through your own reviewed IaC. On the Mini, log out, remove the dedicated
profile and delete the POC clones/run dirs after preserving review artifacts.
Quarantine worktrees are retained for review and removed explicitly through
`QuarantineApply.cleanup`; cleanup never merges or pushes.

`make -C executors test-cloud` runs cloud mocks and local HTTP fixtures;
`make -C executors check` includes existing laptop and quarantine regressions.
Tests never call AWS, the laptop, a model, or Docker. Existing offline quarantine
integration tests use real local Git and trufflehog with verification disabled.

Sources checked for implementation:
[InvokeAgentRuntime](https://docs.aws.amazon.com/boto3/latest/reference/services/bedrock-agentcore/client/invoke_agent_runtime.html),
[StopRuntimeSession](https://docs.aws.amazon.com/boto3/latest/reference/services/bedrock-agentcore/client/stop_runtime_session.html),
[HTTP contract](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-http-protocol-contract.html),
[V2 snapshot safety](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-v2-optimize.html),
[Claude Bedrock configuration](https://code.claude.com/docs/en/amazon-bedrock),
[boto3 pin](https://pypi.org/project/boto3/1.44.18/),
[Claude Code pin](https://www.npmjs.com/package/@anthropic-ai/claude-code/v/2.1.335).
