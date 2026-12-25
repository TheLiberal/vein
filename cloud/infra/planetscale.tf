# The provider creates branches only. Bootstrap a new Postgres database via the CLI.
variable "cluster_size" { type = string }
resource "terraform_data" "catalog" {
  input = var.cluster_size
  provisioner "local-exec" {
    environment = { SIZE = self.input }
    command     = "pscale database create vein-cloud-catalog --engine postgresql --org acquisity --region aws-us-east-2 --replicas 2 --cluster-size \"$SIZE\" --wait"
  }
  lifecycle { prevent_destroy = true }
}
resource "planetscale_postgres_branch" "rehearsal" {
  organization       = "acquisity"
  database           = "vein-cloud-catalog"
  name               = "vein-cloud-rehearsal"
  region             = "aws-us-east-2"
  deletion_protected = true
  depends_on         = [terraform_data.catalog]
  lifecycle { prevent_destroy = true }
}
