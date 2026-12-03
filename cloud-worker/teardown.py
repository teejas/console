"""Print-only non-IAM teardown; keeps the budget alarm and delegates IAM to IaC."""
from __future__ import annotations
import argparse
import re
from deploy import aws, image, load_config


def commands(config, runtime_id):
    if not re.fullmatch(r'[A-Za-z0-9_-]+', runtime_id): raise ValueError('INVALID_RUNTIME_ID')
    return [aws(config, 'bedrock-agentcore-control', 'delete-agent-runtime', '--agent-runtime-id', runtime_id),
        '# Wait for runtime deletion before ECR/log cleanup. Keep the budget alarm.',
        aws(config, 'ecr', 'delete-repository', '--repository-name', config['ecr_repository'], '--force'),
        aws(config, 'logs', 'delete-log-group', '--log-group-name', '/aws/bedrock-agentcore/runtimes/' + runtime_id + '-DEFAULT'),
        'docker rmi ' + image(config),
        '# If the runtime created a workload identity, delete it by its recorded name:',
        aws(config, 'bedrock-agentcore-control', 'delete-workload-identity', '--name', '<recorded-workload-id>'),
        '# Remove IAM resources separately through your own reviewed IaC, never hand-run IAM.',
        '# Mini: aws sso logout; remove the dedicated SSO profile and the POC run/clone directories after preserving review artifacts.']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True); parser.add_argument('--runtime-id', required=True)
    parser.add_argument('--dry-run', action='store_true', default=True)
    args = parser.parse_args(); print('\n'.join(commands(load_config(args.config), args.runtime_id)))


if __name__ == '__main__': main()
