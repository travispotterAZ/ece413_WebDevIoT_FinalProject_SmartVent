#!/bin/bash
# First-boot setup for the SmartVent web server (Amazon Linux 2023 on EC2).
# Passed as EC2 user data when the instance is launched; runs once as root.
#
# Installs nginx, adds basic security headers, and installs
# /usr/local/bin/smartvent-deploy, which copies the site bundle (web.zip)
# from the private deploy bucket into nginx's web root. tools/deploy_web.sh
# uploads a new bundle and runs that script through AWS Systems Manager, so
# the server needs no SSH access.
set -euxo pipefail

BUCKET="smartvent-web-deploy-377644133079"
REGION="us-east-2"

dnf install -y nginx unzip

# Extra settings in nginx's http block. The default server inherits these
# headers because it defines no add_header of its own.
cat > /etc/nginx/conf.d/smartvent.conf <<'EOF'
server_tokens off;                                   # don't advertise the nginx version
add_header X-Content-Type-Options "nosniff" always;  # browsers must trust declared file types
add_header X-Frame-Options "DENY" always;            # the site can't be framed by another site
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
EOF

cat > /usr/local/bin/smartvent-deploy <<EOF
#!/bin/bash
# Replaces the website with the latest bundle from S3.
set -euo pipefail
tmp=\$(mktemp -d)
aws s3 cp "s3://${BUCKET}/web.zip" "\$tmp/web.zip" --region ${REGION} --only-show-errors
unzip -q "\$tmp/web.zip" -d "\$tmp/site"
rm -rf /usr/share/nginx/html/*
cp -r "\$tmp/site/." /usr/share/nginx/html/
rm -rf "\$tmp"
echo "SmartVent site deployed at \$(date -u)"
EOF
chmod 755 /usr/local/bin/smartvent-deploy

/usr/local/bin/smartvent-deploy
systemctl enable --now nginx
