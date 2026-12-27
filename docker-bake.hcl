# Builds the image and the two programs from others in it. Use
# scripts/build-image.sh, or without it: docker buildx bake --load

# Our QEMU from a registry, to save the 3 minutes of building it.
variable "QEMU_IMAGE" {
  default = ""
}

variable "TAG" {
  default = "freshboot:local"
}

group "default" {
  targets = ["freshboot"]
}

target "freshboot" {
  dockerfile = "docker/Dockerfile"
  contexts = {
    ffmpeg = "target:ffmpeg"
    qemu   = QEMU_IMAGE == "" ? "target:qemu" : "docker-image://${QEMU_IMAGE}"
  }
  tags      = [TAG]
  platforms = ["linux/amd64"]
}

# Always for amd64. The arm64 image does not use them.
target "ffmpeg" {
  context   = "docker/ffmpeg"
  platforms = ["linux/amd64"]
}

target "qemu" {
  context   = "docker/qemu"
  platforms = ["linux/amd64"]
}
