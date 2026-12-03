"""Print-only non-IAM deployment recipe. Never imports an AWS SDK or runs commands."""
from __future__ import annotations
import argparse
import json
from pathlib import Path
import re
import shlex
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from executors.cloud_protocol import CloudConfig

def image(config):
    cloud = config['cloud_config']
    return f'{cloud.account_id}.dkr.ecr.{cloud.region}.amazonaws.com/{config['ecr_repository']}:{config['image_tag']}'


def load_config(path):
    config = json.loads(Path(path).read_text())
    cloud = CloudConfig.from_dict(config['cloud'])
    if not cloud.execution_role_valid(config['execution_role_arn']):
        raise ValueError('INVALID_EXECUTION_ROLE')
    if not re.fullmatch(r'[A-Za-z0-9_-]+', config['admin_profile']): raise ValueError('INVALID_PROFILE')
    if not re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+', config['budget_email']): raise ValueError('INVALID_EMAIL')
    if not config.get('git_author_name') or not config.get('git_author_email'): raise ValueError('GIT_AUTHOR_CONFIG_REQUIRED')
    for key in ('runtime_name', 'ecr_repository', 'budget_name', 'image_tag'):
        if not isinstance(config.get(key), str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', config[key]): raise ValueError('MISSING_OR_INVALID_RESOURCE_NAME')
    if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*', config['runtime_name']): raise ValueError('INVALID_RUNTIME_NAME')
    return {**config, 'cloud_config': cloud}


def aws(config, *args):
    return shlex.join(['aws', *args, '--profile', config['admin_profile'], '--region', config['cloud_config'].region])


def commands(config):
    cloud = config['cloud_config']; target_image = image(config)
    runtime = {'agentRuntimeName': config['runtime_name'], 'roleArn': config['execution_role_arn'],
        'agentRuntimeArtifact': {'containerConfiguration': {'containerUri': target_image}},
        'networkConfiguration': {'networkMode': 'PUBLIC'}, 'platformVersion': 'V2',
        'lifecycleConfiguration': {'idleRuntimeSessionTimeout': 300},
        'environmentVariables': {'POC_PUBLIC_REPO': cloud.public_repo, 'AWS_REGION': cloud.region,
            'EXECUTOR_GIT_AUTHOR_NAME': config['git_author_name'], 'EXECUTOR_GIT_AUTHOR_EMAIL': config['git_author_email']}}
    notifications = [{'Notification': {'NotificationType': 'ACTUAL', 'ComparisonOperator': 'GREATER_THAN',
        'Threshold': threshold, 'ThresholdType': 'PERCENTAGE'},
        'Subscribers': [{'SubscriptionType': 'EMAIL', 'Address': config['budget_email']}]} for threshold in (50, 80, 100)]
    return [
        '# Print-only. Review and run non-IAM commands after provisioning IAM separately through your own reviewed IaC.',
        aws(config, 'ecr', 'create-repository', '--repository-name', config['ecr_repository']),
        aws(config, 'ecr', 'get-login-password') + ' | docker login --username AWS --password-stdin ' + target_image.split('/')[0],
        shlex.join(['docker', 'build', '--platform', 'linux/arm64', '-f', 'cloud-worker/Dockerfile', '-t', target_image, '.']),
        shlex.join(['docker', 'push', target_image]),
        aws(config, 'budgets', 'create-budget', '--account-id', cloud.account_id, '--budget', json.dumps({
            'BudgetName': config['budget_name'], 'BudgetLimit': {'Amount': '50', 'Unit': 'USD'},
            'TimeUnit': 'MONTHLY', 'BudgetType': 'COST'}), '--notifications-with-subscribers', json.dumps(notifications)),
        aws(config, 'bedrock-agentcore-control', 'create-agent-runtime', '--cli-input-json', json.dumps(runtime)),
        '# Record the returned runtime ID/ARN. The operator polls get-agent-runtime until status READY.',
        aws(config, 'bedrock-agentcore-control', 'get-agent-runtime', '--agent-runtime-id', '<runtime-id>'),
        '# Budget alerts do not stop spend. Provision IAM separately through your own reviewed IaC.',
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True); parser.add_argument('--dry-run', action='store_true', default=True)
    args = parser.parse_args()
    print('\n'.join(commands(load_config(args.config))))


if __name__ == '__main__': main()
