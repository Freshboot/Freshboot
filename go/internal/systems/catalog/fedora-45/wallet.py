# Makes a wallet without a password, like open_keyring does for GNOME. KWallet
# opens such a wallet without asking. Nothing can ask it to make one without a
# window, but its sign in module can, so this does what that module does. Run it
# as the person in their desktop.
import hashlib
import os
import socket
import subprocess
import time

folder = os.path.expanduser("~/.local/share/kwalletd")
os.makedirs(folder, 0o700, exist_ok=True)
salt = os.urandom(56)
with open(os.open(folder + "/kdewallet.salt", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as file:
    file.write(salt)
key = hashlib.pbkdf2_hmac("sha512", b"", salt, 50000, 56)

address = os.environ["XDG_RUNTIME_DIR"] + "/kwallet-setup.socket"
server = socket.socket(socket.AF_UNIX)
server.bind(address)
server.listen()
read, write = os.pipe()
os.write(write, key)
os.close(write)
# It needs no screen for this.
environment = os.environ | {"PAM_KWALLET5_LOGIN": address, "QT_QPA_PLATFORM": "offscreen"}
daemon = subprocess.Popen(
    ["ksecretd", "--pam-login", str(read), str(server.fileno())],
    pass_fds=(read, server.fileno()),
    env=environment,
)
try:
    connection = socket.socket(socket.AF_UNIX)
    connection.connect(address)
    connection.sendall("".join(f"{name}={value}\n" for name, value in environment.items()).encode())
    connection.close()
    for _ in range(300):
        if os.path.exists(folder + "/kdewallet.kwl"):
            break
        time.sleep(0.1)
    else:
        raise SystemExit("KWallet made no wallet")
    time.sleep(2)
finally:
    daemon.terminate()
    daemon.wait()
    os.unlink(address)
