FROM --platform=linux/arm64 public.ecr.aws/amazonlinux/amazonlinux:2023
# AgentCore V2 snapshot-safe OpenSSL, per the AWS runtime optimization guide.
RUN dnf swap -y openssl-libs openssl-snapsafe-libs && \
    dnf install -y python3.12 python3.12-pip git nodejs22 nodejs22-npm shadow-utils && dnf clean all
ARG CLAUDE_CODE_VERSION=2.1.335
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} && \
    useradd --create-home --uid 10001 worker
WORKDIR /opt/worker
COPY executors/requirements.txt /opt/worker/executors/requirements.txt
RUN python3.12 -m pip install --no-cache-dir -r executors/requirements.txt
COPY executors/__init__.py executors/exec_runner.py executors/cloud_protocol.py executors/task.schema.json executors/result.schema.json /opt/worker/executors/
COPY cloud-worker/server.py cloud-worker/entrypoint.sh /opt/worker/
RUN chmod 0555 /opt/worker/entrypoint.sh
ENV HOME=/home/worker USER=worker LOGNAME=worker PYTHONPATH=/opt/worker PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
USER worker
EXPOSE 8080
ENTRYPOINT ["/opt/worker/entrypoint.sh"]
