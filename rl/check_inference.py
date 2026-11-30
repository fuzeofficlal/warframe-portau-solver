"""Compare a requested ONNX provider with the saved PyTorch reference."""
import argparse
import json
import tempfile
import uuid
from pathlib import Path

import numpy as np

from infer import session


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--release", type=Path, required=True)
    p.add_argument("--backend", choices=["cpu", "cuda", "directml"], required=True)
    p.add_argument("--device-id", type=int, default=0)
    args = p.parse_args()
    if args.backend == "cuda":
        try:
            import torch
        except ImportError:
            pass
    data = np.load(args.release / "inference_fixture.npz")
    prefix = Path(tempfile.gettempdir()) / f"portau-ort-{uuid.uuid4().hex}"
    runtime = session(args.release / "portau.onnx", args.backend, args.device_id, profile_prefix=prefix)
    result = runtime.run(["logits"], {"observation": data["observation"]})[0]
    np.testing.assert_allclose(result, data["logits"], rtol=0.0008, atol=0.0006)
    profile = Path(runtime.end_profiling())
    try:
        providers = sorted({
            item["args"]["provider"] for item in json.loads(profile.read_text())
            if "provider" in item.get("args", {})
        })
        assert runtime.get_providers()[0] in providers, providers
    finally:
        profile.unlink()
    print(json.dumps({"provider": runtime.get_providers()[0], "device_id": args.device_id,
                      "executed_providers": providers, "cases": len(result),
                      "max_abs_error": float(np.abs(result-data["logits"]).max())}))


if __name__ == "__main__":
    main()
