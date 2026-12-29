"""Bounded local camera recording and reach measurements; no cloud or stock writes."""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import time
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import quote

os.environ["OPENCV_LOG_LEVEL"] = "SILENT"
os.environ["OPENCV_FFMPEG_LOGLEVEL"] = "-8"

import cv2

from procuremate_agent.cameras.credentials import CredentialStore
from procuremate_agent.cloud.state import ConnectedCameraStore
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import HandSampler, load_bundled_hand_model
from procuremate_agent.inference.pipeline import PipelineConfig
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer
from procuremate_agent.inference.trigger import HANDS, hand_search_region, shipped_palms
from scripts.evaluate_event_detection import ObservedPipeline


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--camera-id", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--duration-seconds", type=int, required=True)
    args = parser.parse_args()
    if not 1 <= args.duration_seconds <= 8 * 3600:
        parser.error("duration must be between one second and eight hours")
    args.output.mkdir(mode=0o700, parents=True, exist_ok=False)
    os.umask(0o077)
    receipt = {
        "started_at": datetime.now(UTC).isoformat(),
        "complete": False,
        "purpose": "local capture and reach detection; not product/count acceptance",
        "camera_id": args.camera_id,
        "requested_seconds": args.duration_seconds,
        "sampled_frames": 0,
        "decoded_frames": 0,
        "reach_events": 0,
        "maximum_sample_gap_seconds": 0.0,
        "images_uploaded": 0,
        "inventory_writes": 0,
    }
    result_path = args.output / "receipt.json"
    cap = writer = None
    try:
        camera = next(
            c
            for c in ConnectedCameraStore(
                Path.home() / ".procuremate-agent/connected_cameras.json"
            ).all()
            if c.camera_id == args.camera_id
        )
        if not camera.ip or not camera.rtsp_path or not camera.monitoring_box:
            raise ValueError("saved camera target is incomplete")
        receipt["monitoring_box"] = camera.monitoring_box
        area = NormalizedBox(**camera.monitoring_box)
        hands = shipped_palms(load_bundled_hand_model())
        receipt["trigger_model_id"] = hands.model_id
        palms = HandSampler(hands, region=hand_search_region(area))
        credentials = CredentialStore().get_camera_credentials_for(camera.identity_key, [])
        if not credentials:
            raise ValueError("saved camera login is unavailable")
        uri = (
            f"{camera.rtsp_scheme or 'rtsp'}://{quote(credentials['username'], safe='')}:"
            f"{quote(credentials['password'], safe='')}@{camera.ip}:"
            f"{camera.rtsp_port or 554}{camera.rtsp_path}"
        )
        cap = cv2.VideoCapture(
            uri,
            cv2.CAP_FFMPEG,
            [cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 10000, cv2.CAP_PROP_READ_TIMEOUT_MSEC, 10000],
        )
        del uri, credentials
        if not cap.isOpened():
            raise ValueError("camera stream unavailable")
        start = time.monotonic()

        def clock() -> float:
            return time.monotonic() - start

        buffer = RollingFrameBuffer(clock=clock)
        with (
            (args.output / "reach-events.jsonl").open("x") as events,
            (args.output / "frames.jsonl").open("x") as timeline,
        ):

            def record_event(event: dict[str, object]) -> None:
                receipt["reach_events"] += 1
                events.write(json.dumps(event) + "\n")
                events.flush()

            pipeline = ObservedPipeline(
                camera_id=camera.camera_id,
                room_id="local-evaluation",
                config_revision="local-recording",
                monitoring_box=area,
                pose_sampler=palms,
                pose_model_id=hands.model_id,
                config=PipelineConfig(reach=HANDS.reach),
                result_sink=record_event,
                monotonic=clock,
            )
            next_sample, last_sample = 0.0, 0.0
            first_sample: float | None = None
            while clock() < args.duration_seconds:
                ok, frame = cap.read()
                if not ok or frame is None:
                    raise ValueError("camera stream interrupted")
                receipt["decoded_frames"] += 1
                stamp = clock()
                if stamp < next_sample:
                    continue
                if first_sample is None:
                    first_sample = stamp
                next_sample = first_sample + (math.floor((stamp - first_sample) / 0.2) + 1) * 0.2
                receipt["maximum_sample_gap_seconds"] = max(
                    receipt["maximum_sample_gap_seconds"], stamp - last_sample
                )
                last_sample = stamp
                if writer is None:
                    height, width = frame.shape[:2]
                    receipt["resolution"] = [width, height]
                    writer = cv2.VideoWriter(
                        str(args.output / "camera.mp4"),
                        cv2.VideoWriter.fourcc(*"mp4v"),
                        5,
                        (width, height),
                    )
                    if not writer.isOpened():
                        raise ValueError("local recording unavailable")
                writer.write(frame)
                pipeline.process_frame(frame, t=stamp, buffer=buffer)
                receipt["sampled_frames"] += 1
                gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
                timeline.write(
                    json.dumps(
                        {
                            "frame": receipt["sampled_frames"],
                            "elapsed": stamp,
                            "brightness": float(gray.mean()),
                        }
                    )
                    + "\n"
                )
                if receipt["sampled_frames"] % 50 == 0:
                    timeline.flush()
                    result_path.write_text(json.dumps(receipt, indent=2))
                    if shutil.disk_usage(args.output).free < 20 * 1024**3:
                        raise ValueError("recording stopped to preserve free space")
                    if (args.output / "camera.mp4").stat().st_size > 20 * 1024**3:
                        raise ValueError("recording exceeded its size bound")
            receipt["elapsed_seconds"] = clock()
            receipt["complete"] = True
        return 0
    except Exception as error:
        # Raw camera/backend exceptions can contain credentials. Retain only the class.
        receipt["error_type"] = type(error).__name__
        return 1
    finally:
        if cap is not None:
            cap.release()
        if writer is not None:
            writer.release()
        receipt["finished_at"] = datetime.now(UTC).isoformat()
        result_path.write_text(json.dumps(receipt, indent=2))
        print(json.dumps(receipt))


if __name__ == "__main__":
    raise SystemExit(main())
