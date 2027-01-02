# app/graphs/businesses/travel/module.py —— 差旅业务模块（本期第一条闭环）
# 业务：实现 BusinessModule 接口；注册表注册后即可被总控图驱动（docs/AGENTS.md §4 插件式扩展）
from app.graphs.base_subgraph import build_subgraph
from app.graphs.businesses import BusinessModule
from app.graphs.businesses.travel.nodes import build_travel_nodes
from app.graphs.businesses.travel.summary import build_travel_summary


class TravelModule(BusinessModule):
    """差旅报销业务模块"""

    name = "travel"
    invoice_types = ["火车票", "机票", "酒店发票", "打车行程单"]

    def __init__(self, container):
        # 作用：注入依赖容器（图节点闭包使用）
        self._container = container

    def build_graph(self):
        # 作用：构建并编译差旅子图（缓存，避免每次 invoke 重复编译）
        # 业务：#A 子图节点链 = 批处理(识别→硬闸门→验真入池，见 batch.py)→事前申请(整批覆盖)→
        #       合规软闸门(逐票+Σ预算)→审批链(Σ金额分档)
        if getattr(self, "_graph", None) is None:
            nodes = build_travel_nodes(self._container)
            self._graph = build_subgraph(
                self.name,
                [
                    ("process_batch", nodes["process_batch"]),
                    ("match_advance", nodes["match_advance"]),
                    ("check_compliance", nodes["check_compliance"]),
                    ("collect_evidence", nodes["collect_evidence"]),
                    ("build_approval_chain", nodes["build_approval_chain"]),
                ],
            )
        return self._graph

    def policy_rules(self) -> dict:
        # 作用：读 policy/travel.yaml
        return self._container.policies.load(self.name)

    def bind_tools(self) -> list[str]:
        return ["ocr_tool", "verify_tool", "advance_tool", "notify_tool", "email_tool"]

    def build_summary(self, state: dict) -> str:
        """业务：审核图只写规则总结，调查结果不得进入通知或检查点。"""
        return build_travel_summary(state)
