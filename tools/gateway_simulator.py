"""Simulates the ESP32-S3 gateway and its nRF52840 nodes for testing.

It connects to AWS IoT Core exactly as the real gateway does (same client ID,
certificate and topics), publishes a status for each node every few seconds,
and responds to commands using the same automatic rule as the firmware. Use it
to develop and demo the cloud and web app before the hardware is ready.

Only one client can use the ID "smartvent-gateway" at a time, so stop the
simulator before powering the real gateway, or each will keep disconnecting
the other.

Usage (from the repository root):
    uv run --with paho-mqtt python tools/gateway_simulator.py --certs ../smartvent-certs
    # or: pip install paho-mqtt, then python tools/gateway_simulator.py --certs ...

Options:
    --nodes R1,R2           node IDs to simulate
    --interval 2            seconds between status messages
    --ignore-commands R2    nodes that receive commands but never act on them
                            (for testing the dashboard's "did not confirm")
"""

import argparse
import json
import random
import threading
import time
from pathlib import Path

import paho.mqtt.client as mqtt

DEFAULT_ENDPOINT = "a2kklffzdkg9y7-ats.iot.us-east-2.amazonaws.com"
CLIENT_ID = "smartvent-gateway"
HYSTERESIS_C = 0.5  # close only when this far below the threshold


class SimulatedNode:
    """One sensor node: an SHT31-like temperature/humidity source and a vent LED."""

    def __init__(self, node_id, start_temp):
        self.node = node_id
        self.temperature = start_temp
        self.humidity = random.uniform(35, 50)
        self.mode = "AUTO"
        self.vent = "CLOSED"
        self.threshold = 25.0  # matches node.ino and the cloud default
        self.apply_automatic_rule()

    def step(self):
        """Drift the readings a little, like a real room."""
        self.temperature += random.uniform(-0.15, 0.15)
        self.humidity = min(90, max(10, self.humidity + random.uniform(-0.3, 0.3)))
        if self.mode == "AUTO":
            self.apply_automatic_rule()

    def apply_automatic_rule(self):
        """Open above the threshold, close once 0.5 C below it, otherwise hold."""
        if self.temperature > self.threshold:
            self.vent = "OPEN"
        elif self.temperature < self.threshold - HYSTERESIS_C:
            self.vent = "CLOSED"

    def handle(self, message):
        """Apply a command from the cloud. Returns True if the state may have changed."""
        command = message.get("command")
        if command in ("OPEN", "CLOSE", "HALF_OPEN"):
            self.mode = "MANUAL"
            self.vent = {"OPEN": "OPEN", "CLOSE": "CLOSED", "HALF_OPEN": "HALF_OPEN"}[command]
        elif command == "AUTO":
            self.mode = "AUTO"  # returning to automatic restores sensor-based control
            self.apply_automatic_rule()
        elif command == "SET" and isinstance(message.get("threshold_c"), (int, float)):
            self.threshold = float(message["threshold_c"])
            if self.mode == "AUTO":
                self.apply_automatic_rule()
        elif command == "PING":
            print(f"[{self.node}] PING: LED flashes three times")
        else:
            print(f"[{self.node}] ignoring unknown command {message}")
            return False
        return True

    def status(self):
        return {
            "node": self.node,
            "temperature_c": round(self.temperature, 2),
            "humidity_pct": round(self.humidity, 2),
            "mode": self.mode,
            "vent": self.vent,
            "threshold_c": self.threshold,
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--certs", required=True, help="folder with AmazonRootCA1.pem, device-certificate.pem.crt, private.pem.key")
    parser.add_argument("--endpoint", default=DEFAULT_ENDPOINT)
    parser.add_argument("--nodes", default="R1,R2")
    parser.add_argument("--interval", type=float, default=2.0)
    parser.add_argument("--ignore-commands", default="", help="comma-separated node IDs that ignore commands")
    args = parser.parse_args()

    certs = Path(args.certs)
    ignore = {n for n in args.ignore_commands.split(",") if n}
    # R1 starts warm (vent opens), R2 starts cool (vent closed), so the two
    # cards look different on the dashboard.
    nodes = {
        node_id: SimulatedNode(node_id, 28.0 if i == 0 else 24.0)
        for i, node_id in enumerate(n.strip() for n in args.nodes.split(",") if n.strip())
    }
    lock = threading.Lock()

    client = mqtt.Client(callback_api_version=mqtt.CallbackAPIVersion.VERSION2, client_id=CLIENT_ID)
    client.tls_set(
        ca_certs=str(certs / "AmazonRootCA1.pem"),
        certfile=str(certs / "device-certificate.pem.crt"),
        keyfile=str(certs / "private.pem.key"),
    )
    client.reconnect_delay_set(min_delay=1, max_delay=30)  # retry after a disconnect

    def publish(sim):
        topic = f"smartvent/{sim.node}/status"
        client.publish(topic, json.dumps(sim.status()), qos=1)
        print(f"-> {topic} {sim.status()}")

    def on_connect(client, userdata, flags, reason_code, properties):
        print(f"connected to {args.endpoint}: {reason_code}")
        # Subscribe on every (re)connect, like the firmware should.
        client.subscribe("smartvent/+/command", qos=1)

    def on_disconnect(client, userdata, flags, reason_code, properties):
        print(f"disconnected ({reason_code}); reconnecting…")

    def on_message(client, userdata, msg):
        # Route by the node ID in the topic, as the gateway does over BLE.
        node_id = msg.topic.split("/")[1]
        try:
            message = json.loads(msg.payload)
        except ValueError:
            print(f"<- {msg.topic} bad JSON, ignored")
            return
        print(f"<- {msg.topic} {message}")
        sim = nodes.get(node_id)
        if sim is None:
            print(f"   no node {node_id}; ignored")
            return
        if node_id in ignore:
            print(f"   {node_id} is set to ignore commands")
            return
        with lock:
            if sim.handle(message):
                publish(sim)  # report the new state right away

    client.on_connect = on_connect
    client.on_disconnect = on_disconnect
    client.on_message = on_message
    client.connect(args.endpoint, 8883)
    client.loop_start()

    try:
        while True:
            time.sleep(args.interval)
            if not client.is_connected():
                continue
            with lock:
                for sim in nodes.values():
                    sim.step()
                    publish(sim)
    except KeyboardInterrupt:
        print("stopping")
    finally:
        client.loop_stop()
        client.disconnect()


if __name__ == "__main__":
    main()
