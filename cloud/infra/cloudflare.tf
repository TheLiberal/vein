variable "cloudflare_account" { type = string }
variable "vein_zone" { type = string }
resource "cloudflare_r2_bucket" "replicas" {
  account_id = var.cloudflare_account
  name       = "vein-cloud-replicas"
  location   = "enam"
  lifecycle { prevent_destroy = true }
}
# Wrangler owns script versions, migrations and static assets.
resource "cloudflare_workers_custom_domain" "workers" {
  for_each   = { api = "vein-cloud-edge", app = "vein-cloud-console" }
  account_id = var.cloudflare_account
  zone_id    = var.vein_zone
  hostname   = "${each.key}.vein.run"
  service    = each.value
  lifecycle { prevent_destroy = true }
}
resource "cloudflare_dns_record" "direct" {
  zone_id = var.vein_zone
  name    = "direct.vein.run"
  type    = "CNAME"
  content = aws_lb.direct.dns_name
  ttl     = 60
  proxied = false
  lifecycle { prevent_destroy = true }
}
