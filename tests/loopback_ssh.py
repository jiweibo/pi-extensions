"""Ephemeral SSH endpoint. No login shell, system sshd, authorized_keys or agent."""
import asyncio
import os
from pathlib import Path
import sys

import asyncssh


async def serve(root):
    host = asyncssh.generate_private_key("ssh-ed25519")
    client = asyncssh.generate_private_key("ssh-ed25519")
    client.write_private_key(root/"client")
    allowed = asyncssh.import_authorized_keys(client.export_public_key().decode())

    async def command(channel):
        if channel.command == "true":
            channel.exit(0)
            return
        # Only the test client has the key. Run the actual generated worker
        # command with clean environment and no login/profile processing.
        if not channel.command or not channel.command.startswith("if "):
            channel.exit(126)
            return
        child = await asyncio.create_subprocess_exec(
            "/bin/sh", "-c", channel.command, cwd=root,
            env=dict(HOME=str(root/"remote-home"), PATH=os.environ["PATH"],
                     LANG=os.environ["LANG"], TMPDIR=str(root)),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE)
        try:
            await channel.redirect(stdin=child.stdin, stdout=child.stdout,
                                   stderr=child.stderr, send_eof=False)
            channel.exit(await child.wait())
            await channel.wait_closed()
        finally:
            child.stdin.close()
            if child.returncode is None:
                child.terminate()
                await child.wait()

    async with await asyncssh.listen(
            "127.0.0.1", 0, server_host_keys=[host], authorized_client_keys=allowed,
            process_factory=command, encoding=None, config=None) as listener:
        port = listener.get_port()
        (root/"known").write_text(f"[127.0.0.1]:{port} " + host.export_public_key().decode())
        (root/"config").write_text(f"""Host *
 HostName 127.0.0.1
 Port {port}
 User fixture
 IdentityFile "{root}/client"
 IdentityAgent none
 IdentitiesOnly yes
 BatchMode yes
 PreferredAuthentications publickey
 StrictHostKeyChecking yes
 UserKnownHostsFile "{root}/known"
 GlobalKnownHostsFile /dev/null
 UpdateHostKeys no
 ClearAllForwardings yes
""")
        print("READY", flush=True)
        await asyncio.to_thread(sys.stdin.read)


if __name__ == "__main__":
    os.umask(0o077)
    asyncio.run(serve(Path(sys.argv[1])))
