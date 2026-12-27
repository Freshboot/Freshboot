# The devices Freshboot uses and nothing else. Less code that a machine can
# reach, and a faster build.
CONFIG_Q35=y
CONFIG_HYPERV=y

CONFIG_VIRTIO_PCI=y
CONFIG_VIRTIO_BLK=y
CONFIG_VIRTIO_NET=y
CONFIG_VIRTIO_SERIAL=y
CONFIG_VIRTIO_GPU=y
CONFIG_VIRTIO_VGA=y
# Virtio-vga is built on it.
CONFIG_VGA_PCI=y

CONFIG_USB_XHCI_PCI=y
CONFIG_USB_HID=y
CONFIG_HDA=y
