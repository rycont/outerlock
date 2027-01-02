#!/usr/bin/env python3
"""Stub of the two portals the host-hook check talks to.

It is not the real portal: it answers the same D-Bus surface so the app's
readback path can be exercised where no desktop portal exists. Everything it
serves comes from the directory named on the command line.
"""
import os
import sys

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

PORTAL = "org.freedesktop.portal.Desktop"
PORTAL_PATH = "/org/freedesktop/portal/desktop"
DOCUMENTS = "org.freedesktop.portal.Documents"
DOCUMENTS_PATH = "/org/freedesktop/portal/documents"
REQUEST = "org.freedesktop.portal.Request"
CHOOSER = "org.freedesktop.portal.FileChooser"

root = os.path.abspath(sys.argv[1])
document_id = sys.argv[2]
host_path = sys.argv[3] if len(sys.argv) > 3 else "/etc/ld.so.preload"
mount = os.path.join(root, "mount")


class Documents(dbus.service.Object):
    @dbus.service.method(DOCUMENTS, in_signature="", out_signature="ay")
    def GetMountPoint(self):
        return dbus.ByteArray((mount + "\0").encode())

    @dbus.service.method(DOCUMENTS, in_signature="as", out_signature="a{say}")
    def GetHostPaths(self, ids):
        return dbus.Dictionary(
            {str(i): dbus.ByteArray((host_path + "\0").encode()) for i in ids},
            signature="say",
        )

    @dbus.service.method("org.freedesktop.DBus.Properties", in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        if interface == DOCUMENTS:
            return dbus.Dictionary({"version": dbus.UInt32(5)}, signature="sv")
        return dbus.Dictionary({}, signature="sv")

    @dbus.service.method("org.freedesktop.DBus.Properties", in_signature="ss", out_signature="v")
    def Get(self, interface, name):
        if interface == DOCUMENTS and name == "version":
            return dbus.UInt32(5)
        raise dbus.exceptions.DBusException("unknown property")


class Request(dbus.service.Object):
    @dbus.service.signal(REQUEST, signature="ua{sv}")
    def Response(self, code, results):
        pass

    def answer(self, uri):
        print(f"emitting response on {self._object_path}", flush=True)
        self.Response(
            dbus.UInt32(0),
            dbus.Dictionary({"uris": dbus.Array([uri], signature="s")}, signature="sv"),
        )
        self.remove_from_connection()


class Portal(dbus.service.Object):
    def __init__(self, bus_name, path):
        super().__init__(bus_name, path)
        self.bus_name = bus_name

    @dbus.service.method(CHOOSER, in_signature="ssa{sv}", out_signature="o",
                         sender_keyword="sender")
    def OpenFile(self, parent, title, options, sender=None):
        token = str(options.get("handle_token", "token"))
        path = f"{PORTAL_PATH}/request/{sender[1:].replace('.', '_')}/{token}"
        request = Request(self.bus_name, path)
        uri = f"file://{mount}/{document_id}/ld.so.preload"
        GLib.timeout_add(150, lambda: (request.answer(uri), False)[1])
        return dbus.ObjectPath(path)


def main():
    DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    bus_name = dbus.service.BusName(PORTAL, bus)
    documents_name = dbus.service.BusName(DOCUMENTS, bus)
    Portal(bus_name, PORTAL_PATH)
    Documents(documents_name, DOCUMENTS_PATH)
    print("stub portal ready", flush=True)
    GLib.MainLoop().run()


if __name__ == "__main__":
    main()
