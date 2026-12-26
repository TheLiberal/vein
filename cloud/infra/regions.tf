# IAD remains at its existing address in fly.tf. Each additional pool needs
# a distinct TLS origin so a lease can only reach the selected host.
variable "additional_pool_regions" {
  type    = set(string)
  default = []
  validation {
    condition     = length(setsubtract(var.additional_pool_regions, ["fra", "sin"])) == 0
    error_message = "Additional pools must be fra (eu-central) or sin (ap-southeast)."
  }
}
resource "fly_app" "regional" {
  for_each = var.additional_pool_regions
  name     = "vein-cloud-pool-${each.key}"
  org      = "personal"
  lifecycle { prevent_destroy = true }
}
resource "fly_volume" "regional" {
  for_each = fly_app.regional
  app      = each.value.name
  region   = each.key
  name     = "vein_cloud_nvme"
  size     = 50
  lifecycle { prevent_destroy = true }
}
resource "fly_machine" "regional" {
  for_each = fly_app.regional
  app      = each.value.name
  region   = each.key
  image    = var.images.pool
  cpus     = 2
  cputype  = "performance"
  memorymb = 4096
  mounts   = [{ volume = fly_volume.regional[each.key].id, path = "/var/lib/vein-cloud" }]
  services = [{ protocol = "tcp", internal_port = 9092, ports = [{ port = 443, handlers = ["tls", "http"] }] }]
  lifecycle { prevent_destroy = true }
}
resource "fly_ip" "regional" {
  for_each = fly_app.regional
  app      = each.value.name
  type     = "v4"
}
output "pool_origins" {
  value = merge({ iad = "https://${fly_app.vein["pool"].name}.fly.dev" }, { for code, app in fly_app.regional : code => "https://${app.name}.fly.dev" })
}
