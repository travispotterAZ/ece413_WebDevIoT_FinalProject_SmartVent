#!/bin/bash
# Deploys the web/ folder to the SmartVent EC2 server.
#
# 1. Zips web/ into a bundle and uploads it to the private deploy bucket.
# 2. Tells the server, through AWS Systems Manager Run Command, to run
#    /usr/local/bin/smartvent-deploy (installed by tools/ec2-user-data.sh),
#    which copies the bundle into nginx's web root.
#
# Run from the repository root (Git Bash) after `aws login --profile smartvent`:
#     bash tools/deploy_web.sh
set -euo pipefail

export AWS_PROFILE="${AWS_PROFILE:-smartvent}"
export AWS_REGION="${AWS_REGION:-us-east-2}"
BUCKET="smartvent-web-deploy-377644133079"
INSTANCE_TAG="smartvent-web"

cd "$(dirname "$0")/.."
bundle="$(mktemp -d)/web.zip"

# Python's zipfile is used because Windows Git Bash has no zip command.
python -I - "$bundle" <<'EOF'
import pathlib, sys, zipfile
root = pathlib.Path("web")
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    for f in sorted(root.rglob("*")):
        if f.is_file():
            z.write(f, f.relative_to(root).as_posix())
print(f"bundled {len(z.namelist())} files")
EOF

aws s3 cp "$bundle" "s3://$BUCKET/web.zip" --only-show-errors
echo "uploaded bundle to s3://$BUCKET/web.zip"

instance_id=$(aws ec2 describe-instances \
  --filters "Name=tag:Name,Values=$INSTANCE_TAG" "Name=instance-state-name,Values=running" \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)
if [ "$instance_id" = "None" ]; then
  echo "No running instance tagged $INSTANCE_TAG; start it in the EC2 console first." >&2
  exit 1
fi

# MSYS_NO_PATHCONV stops Git Bash on Windows rewriting "/usr/local/bin/..." into a Windows path.
command_id=$(MSYS_NO_PATHCONV=1 aws ssm send-command --instance-ids "$instance_id" \
  --document-name AWS-RunShellScript --comment "Deploy SmartVent site" \
  --parameters 'commands=["/usr/local/bin/smartvent-deploy"]' \
  --query Command.CommandId --output text)
aws ssm wait command-executed --command-id "$command_id" --instance-id "$instance_id"
aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance_id" \
  --query StandardOutputContent --output text

ip=$(aws ec2 describe-instances --instance-ids "$instance_id" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' --output text)
echo "Done: http://$ip/"
