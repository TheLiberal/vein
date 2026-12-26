variable "images" { type = object({ control = string, pool = string }) }
resource "fly_app" "vein" {
  for_each = var.images
  name     = "vein-cloud-${each.key}"
  org      = "personal"
  lifecycle { prevent_destroy = true }
}
resource "fly_volume" "nvme" {
  name   = "vein_cloud_nvme"
  region = "iad"
  size   = 50
  app    = fly_app.vein["pool"].name
  lifecycle { prevent_destroy = true }
}
resource "fly_machine" "vein" {
  for_each = var.images
  app      = fly_app.vein[each.key].name
  region   = each.key == "pool" ? "iad" : "ord"
  image    = each.value
  cpus     = 2
  cputype  = "performance"
  memorymb = 4096
  mounts   = each.key == "pool" ? [{ volume = fly_volume.nvme.id, path = "/var/lib/vein-cloud" }] : []
  services = [{ protocol = "tcp", internal_port = each.key == "pool" ? 9092 : 8080, ports = [{ port = 443, handlers = ["tls", "http"] }] }]
  lifecycle { prevent_destroy = true }
}
resource "fly_ip" "ingress" {
  for_each = var.images
  app      = fly_app.vein[each.key].name
  type     = "v4"
}

# A second control process shares the app's TLS route and voter set.
resource "fly_machine" "control_secondary" {
  app      = fly_app.vein["control"].name
  region   = "iad"
  image    = var.images.control
  cpus     = 2
  cputype  = "performance"
  memorymb = 4096
  services = [{ protocol = "tcp", internal_port = 8080, ports = [{ port = 443, handlers = ["tls", "http"] }] }]
  lifecycle { prevent_destroy = true }
}
