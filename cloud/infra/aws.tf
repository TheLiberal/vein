variable "accounts" {
  type = object({ cloud = string, vault = string })
  validation {
    condition     = var.accounts.cloud != var.accounts.vault && alltrue([for id in var.accounts : can(regex("^[0-9]{12}$", id)) && id != "553906650682"])
    error_message = "Supply two independent Vein member accounts."
  }
}
provider "aws" {
  region              = "us-east-2"
  profile             = "vein-cloud"
  allowed_account_ids = [var.accounts.cloud]
}
provider "aws" {
  alias               = "vault"
  region              = "us-east-2"
  profile             = "vein-vault"
  allowed_account_ids = [var.accounts.vault]
}
resource "aws_s3_bucket" "vault" {
  provider            = aws.vault
  bucket              = "vein-cloud-vault-${var.accounts.vault}"
  object_lock_enabled = true
  lifecycle { prevent_destroy = true }
}
resource "aws_s3_bucket_versioning" "vault" {
  provider = aws.vault
  bucket   = aws_s3_bucket.vault.id
  versioning_configuration { status = "Enabled" }
}
resource "aws_s3_bucket_object_lock_configuration" "vault" {
  provider = aws.vault
  bucket   = aws_s3_bucket_versioning.vault.bucket
  rule {
    default_retention {
      mode = "COMPLIANCE"
      days = 30
    }
  }
  lifecycle { prevent_destroy = true }
}
resource "aws_s3_bucket_public_access_block" "vault" {
  provider                = aws.vault
  bucket                  = aws_s3_bucket.vault.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
resource "aws_iam_policy" "shipper" {
  provider = aws.vault
  name     = "vein-cloud-append"
  policy   = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["s3:PutObject"], Resource = "${aws_s3_bucket.vault.arn}/tenants/*" }] })
}
variable "standby_ami" { type = string }
variable "certificate_arn" { type = string }
resource "aws_vpc" "cloud" {
  cidr_block = "10.81.0.0/16"
  tags       = { Name = "vein-cloud" }
}
resource "aws_subnet" "cloud" {
  vpc_id     = aws_vpc.cloud.id
  cidr_block = "10.81.1.0/24"
  tags       = { Name = "vein-cloud-standby" }
}
resource "aws_internet_gateway" "cloud" {
  vpc_id = aws_vpc.cloud.id
  tags   = { Name = "vein-cloud" }
}
resource "aws_route_table" "cloud" {
  vpc_id = aws_vpc.cloud.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.cloud.id
  }
}
resource "aws_route_table_association" "cloud" {
  subnet_id      = aws_subnet.cloud.id
  route_table_id = aws_route_table.cloud.id
}
resource "aws_security_group" "edge" {
  name   = "vein-cloud-ingress"
  vpc_id = aws_vpc.cloud.id
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    from_port   = 8080
    to_port     = 8080
    protocol    = "tcp"
    cidr_blocks = [aws_subnet.cloud.cidr_block]
  }
}
resource "aws_security_group" "gateway" {
  name   = "vein-cloud-gateway"
  vpc_id = aws_vpc.cloud.id
  ingress {
    from_port       = 8080
    to_port         = 8080
    protocol        = "tcp"
    security_groups = [aws_security_group.edge.id]
  }
  egress {
    from_port   = 9092
    to_port     = 9092
    protocol    = "tcp"
    cidr_blocks = [aws_subnet.cloud.cidr_block]
  }
  egress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
variable "gateway_ami" { type = string }
resource "aws_security_group" "standby" {
  name   = "vein-cloud-standby"
  vpc_id = aws_vpc.cloud.id
  ingress {
    from_port       = 9092
    to_port         = 9092
    protocol        = "tcp"
    security_groups = [aws_security_group.gateway.id]
  }
  egress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
resource "aws_instance" "gateway" {
  ami                         = var.gateway_ami
  instance_type               = "c8g.medium"
  subnet_id                   = aws_subnet.cloud.id
  associate_public_ip_address = true
  vpc_security_group_ids      = [aws_security_group.gateway.id]
  root_block_device { encrypted = true }
  iam_instance_profile = aws_iam_instance_profile.gateway.name
  user_data            = <<-SCRIPT
 #!/bin/sh
 set -eu
 mkdir -p /etc/systemd/system/vein-cloud-direct.service.d
 printf '[Service]\nEnvironment=STANDBY_IP=${aws_instance.standby.private_ip}\n' > /etc/systemd/system/vein-cloud-direct.service.d/standby.conf
 systemctl daemon-reload
 systemctl enable --now vein-cloud-direct.service
 SCRIPT
  metadata_options { http_tokens = "required" }
  tags = { Name = "vein-cloud-gateway" }
  lifecycle { prevent_destroy = true }
}
resource "aws_instance" "standby" {
  ami                         = var.standby_ami
  instance_type               = "c8gd.large"
  subnet_id                   = aws_subnet.cloud.id
  associate_public_ip_address = true
  vpc_security_group_ids      = [aws_security_group.standby.id]
  root_block_device { encrypted = true }
  user_data = "#!/bin/sh\nset -eu\nsystemctl enable --now vein-cloud-host.service\n"
  metadata_options { http_tokens = "required" }
  tags = { Name = "vein-cloud-standby" }
  lifecycle { prevent_destroy = true }
}
resource "aws_lb" "direct" {
  enable_deletion_protection = true
  lifecycle { prevent_destroy = true }
  name               = "vein-cloud-direct"
  load_balancer_type = "network"
  subnets            = [aws_subnet.cloud.id]
  security_groups    = [aws_security_group.edge.id]
  depends_on         = [aws_route_table_association.cloud]
}
resource "aws_lb_target_group" "direct" {
  name     = "vein-cloud-direct"
  port     = 8080
  protocol = "TCP"
  vpc_id   = aws_vpc.cloud.id
}
resource "aws_lb_target_group_attachment" "direct" {
  target_group_arn = aws_lb_target_group.direct.arn
  target_id        = aws_instance.gateway.id
}
resource "aws_lb_listener" "direct" {
  load_balancer_arn = aws_lb.direct.arn
  port              = 443
  protocol          = "TLS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-3-2021-06"
  certificate_arn   = var.certificate_arn
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.direct.arn
  }
}

resource "aws_dynamodb_table" "journal" {
  name         = "vein-cloud-journal"
  billing_mode = "PAY_PER_REQUEST"
  ttl {
    attribute_name = "expires"
    enabled        = true
  }
  hash_key  = "tenant"
  range_key = "id"
  attribute {
    name = "tenant"
    type = "S"
  }
  attribute {
    name = "id"
    type = "S"
  }
  deletion_protection_enabled = true
  point_in_time_recovery { enabled = true }
  lifecycle { prevent_destroy = true }
}
resource "aws_iam_role" "gateway" {
  name               = "vein-cloud-gateway"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }] })
}
resource "aws_iam_role_policy" "journal" {
  name   = "vein-cloud-journal"
  role   = aws_iam_role.gateway.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query"], Resource = aws_dynamodb_table.journal.arn }] })
}
resource "aws_iam_instance_profile" "gateway" {
  name = "vein-cloud-gateway"
  role = aws_iam_role.gateway.name
}
resource "aws_s3_bucket_server_side_encryption_configuration" "vault" {
  provider = aws.vault
  bucket   = aws_s3_bucket.vault.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}
resource "aws_s3_bucket_policy" "tls" {
  provider = aws.vault
  bucket   = aws_s3_bucket.vault.id
  policy   = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Deny", Principal = "*", Action = "s3:*", Resource = [aws_s3_bucket.vault.arn, "${aws_s3_bucket.vault.arn}/*"], Condition = { Bool = { "aws:SecureTransport" = "false" } } }] })
}
variable "vault_principals" {
  type = object({ shipper = string, restore = string })
  validation {
    condition     = var.vault_principals.shipper != var.vault_principals.restore && alltrue([for arn in var.vault_principals : can(regex("^arn:aws:iam::[0-9]{12}:role/vein-cloud-[A-Za-z0-9-]+$", arn))])
    error_message = "Separate Vein Cloud operator roles are required."
  }
}
resource "aws_iam_role" "vault" {
  provider           = aws.vault
  for_each           = var.vault_principals
  name               = "vein-cloud-${each.key}"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { AWS = each.value }, Action = "sts:AssumeRole" }] })
  lifecycle {
    precondition {
      condition     = startswith(each.value, "arn:aws:iam::${var.accounts.cloud}:role/vein-cloud-")
      error_message = "Principal must belong to the isolated cloud member."
    }
  }
}
resource "aws_iam_role_policy_attachment" "shipper" {
  provider   = aws.vault
  role       = aws_iam_role.vault["shipper"].name
  policy_arn = aws_iam_policy.shipper.arn
}
resource "aws_iam_role_policy" "restore" {
  provider = aws.vault
  name     = "vein-cloud-vault-read"
  role     = aws_iam_role.vault["restore"].name
  policy   = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = "s3:ListBucket", Resource = aws_s3_bucket.vault.arn }, { Effect = "Allow", Action = "s3:GetObject", Resource = "${aws_s3_bucket.vault.arn}/tenants/*" }] })
}
