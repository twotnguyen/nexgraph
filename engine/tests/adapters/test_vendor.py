"""Hợp đồng với bản Graphify vendor (ADR 0018, 0026): đúng commit đóng băng 0.9.120, đủ module."""
import importlib


def test_vendor_commit_is_frozen_0_9_120():
    from nexgraph_engine import VENDOR_COMMIT
    assert VENDOR_COMMIT == "16127eb30892f997d758efdd894e5e04264edbbb"


def test_vendor_has_expected_modules():
    for mod in ("graphify.sections", "graphify.cpp_resolution", "graphify.go_dispatch",
                "graphify.dfm_resolution", "graphify.extractors.yaml_config",
                "graphify.kotlin_dispatch"):  # kotlin_dispatch có từ 0.9.114
        importlib.import_module(mod)


def test_cluster_uses_native_leiden():
    """Engine cài `graspologic-native` nên vendor phân cụm bằng Leiden như graphify CLI có graspologic.

    Thiếu gói thì `_native_leiden` trả None và vendor lặng lẽ lùi về Louvain: số community lệch graphify mà không
    test nào khác đỏ (đo trên một dự án 66 nghìn node: Louvain 1227 cụm, Leiden 1118 cụm = graphify).
    """
    import networkx as nx

    cluster = importlib.import_module("graphify.cluster")
    g = nx.Graph()
    for a, b in (("a1", "a2"), ("a2", "a3"), ("a1", "a3"), ("b1", "b2"), ("b2", "b3"), ("b1", "b3"), ("a3", "b1")):
        g.add_edge(a, b, weight=1.0)
    partition = cluster._native_leiden(g, resolution=1.0)
    assert partition is not None, "graspologic_native không dùng được: vendor sẽ lùi về Louvain"
    assert set(partition) == set(g.nodes)
    assert partition["a1"] == partition["a2"] == partition["a3"] != partition["b1"] == partition["b2"] == partition["b3"]
