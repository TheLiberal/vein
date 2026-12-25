terraform {
  backend "s3" {
    region       = "us-east-2"
    profile      = "vein-cloud"
    key          = "phase1/terraform.tfstate"
    encrypt      = true
    use_lockfile = true
  }
  required_providers {
    aws         = { source = "hashicorp/aws", version = "~> 6.0" }
    cloudflare  = { source = "cloudflare/cloudflare", version = "~> 5.0" }
    fly         = { source = "fly-apps/fly", version = "0.0.23" }
    planetscale = { source = "planetscale/planetscale", version = "1.23.0" }
  }
}
