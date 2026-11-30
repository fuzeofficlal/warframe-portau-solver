"""Export the same trained actor to ONNX and compact browser weights."""
from __future__ import annotations

import argparse
import base64
import json
from pathlib import Path

import numpy as np
import onnx
import torch
from torch import nn

from train import Policy
from portau_env import OBS_SIZE


def binary32(tensor):
    array = tensor.detach().cpu().numpy().astype("<f4", copy=False)
    return base64.b64encode(array.tobytes(order="C")).decode("ascii")


class Actor(nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(self, observation):
        return self.model(observation)[0]


def main():
    arg = argparse.ArgumentParser()
    arg.add_argument("--checkpoint", type=Path, required=True)
    arg.add_argument("--out", type=Path, required=True)
    args = arg.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    data = torch.load(args.checkpoint, weights_only=True, map_location="cpu")
    model = Policy(data["width"], data.get("prior", False))
    model.load_state_dict(data["model"])
    actor = Actor(model).eval()
    path = args.out / "portau.onnx"
    torch.onnx.export(actor, (torch.zeros((2, model.input_size)),), str(path), dynamo=False,
                      input_names=["observation"], output_names=["logits"], opset_version=13,
                      dynamic_axes={"observation": {0: "batch"}, "logits": {0: "batch"}})
    artifact = onnx.load(path)
    onnx.checker.check_model(artifact)
    layers = [layer for layer in [*model.trunk, model.actor] if isinstance(layer, nn.Linear)]
    (args.out / "policy.json").write_text(json.dumps({
        "revision": 1, "update": data["update"], "validation": data["result"], "prior": model.prior,
        "layers": [{"inputs": lay.in_features, "outputs": lay.out_features,
                    "weights": binary32(lay.weight), "bias": binary32(lay.bias)} for lay in layers],
    }, separators=(",", ":")), encoding="ascii")
    validation = np.random.default_rng(948326).random((128, model.input_size), dtype=np.float32)
    with torch.inference_mode():
        expected = actor(torch.from_numpy(validation)).numpy()
    np.savez(args.out / "inference_fixture.npz", observation=validation, logits=expected)
    print(f"Exported update {data['update']} to {path}")


if __name__ == "__main__":
    main()
