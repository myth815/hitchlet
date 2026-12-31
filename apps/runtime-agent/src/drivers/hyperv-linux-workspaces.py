import json
import os
import pathlib
import pwd
import stat
import subprocess
import uuid


def run(*args):
    return subprocess.check_output(args, text=True).strip()


def canonical_guid(value):
    return str(uuid.UUID(value))


def protected_directory(path):
    path.mkdir(mode=0o755, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError("workspace mount directory is not protected")


def attach(config):
    account = pwd.getpwnam(config["account"])
    if not account.pw_uid:
        raise ValueError("workspace account must be unprivileged")
    root = pathlib.Path("/mnt/hitchlet-workspaces")
    protected_directory(root)
    devices = json.loads(run(
        "lsblk", "--json", "--list", "--output",
        "PATH,PKNAME,TYPE,PARTUUID,PTUUID,FSTYPE,MAJ:MIN,MOUNTPOINTS",
    ))["blockdevices"]
    disk_ids = {pathlib.Path(disk["path"]).name: disk["ptuuid"] for disk in devices if disk["type"] == "disk"}
    selected = []
    for slot in config["workspaces"]:
        target = root / canonical_guid(slot["slotId"])
        matches = [
            device for device in devices
            if device["type"] == "part"
            and device["partuuid"] == canonical_guid(slot["partitionId"])
            and disk_ids.get(pathlib.Path(device["pkname"] or "").name) == canonical_guid(slot["diskId"])
        ]
        if len(matches) != 1:
            raise ValueError("workspace GPT device was not confirmed")
        device = matches[0]
        mounts = {mount for mount in device["mountpoints"] if mount}
        if mounts - {str(target)}:
            raise ValueError("workspace device already mounted elsewhere")
        if device["fstype"] != "ext4":
            if (device["fstype"] or mounts or slot["source"] != "template"
                    or slot.get("initializeFilesystem") != "ext4"):
                raise ValueError("workspace ext4 device was not confirmed")
            if run("wipefs", "--no-act", "--noheadings", "--output", "TYPE", "--", device["path"]):
                raise ValueError("blank workspace already contains a signature")
            run("mkfs.ext4", "-F", "-U", canonical_guid(slot["partitionId"]), "-m", "0", device["path"])
        selected.append((target, device, bool(mounts), slot))
    for target, device, mounted, slot in selected:
        filesystem_id = canonical_guid(slot["partitionId"])
        path = device["path"]
        if run("blkid", "-p", "-s", "UUID", "-o", "value", path) != filesystem_id:
            if mounted or slot["source"] != "template":
                raise ValueError("workspace ext4 identity changed")
            check = subprocess.run(("e2fsck", "-p", path), check=False)
            if check.returncode not in (0, 1):
                raise ValueError("workspace ext4 check failed")
            run("tune2fs", "-U", filesystem_id, path)
            if run("blkid", "-p", "-s", "UUID", "-o", "value", path) != filesystem_id:
                raise ValueError("workspace ext4 identity was not assigned")
        if not mounted:
            protected_directory(target)
            run("mount", "-t", "ext4", "-o", "nodev,nosuid", path, str(target))
        if run("findmnt", "-rn", "-M", str(target), "-o", "MAJ:MIN") != device["maj:min"]:
            raise ValueError("workspace mount identity changed")
        os.chown(target, account.pw_uid, account.pw_gid, follow_symlinks=False)


if __name__ == "__main__":
    with open("/etc/hitchlet-workspaces.json", encoding="utf-8") as source:
        attach(json.load(source))
