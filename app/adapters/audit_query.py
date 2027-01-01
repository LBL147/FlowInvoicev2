"""只投影审计所需字段。审批表为权威，旧单缺少付款行时才使用付款快照。"""


def query_events(execute, dialect: str, filters: dict, limit: int, offset: int) -> tuple[int, list[dict]]:
    """两库共享筛选和分页，方言差异限于取 JSON 字段和时间归一化。"""
    if dialect == "sqlite":
        owner = "json_extract(r.state_json, '$.invoice_input.employee_id')"
        payer = "json_extract(r.state_json, '$.payment.actor')"
        paid = "json_extract(r.state_json, '$.payment.time')"
        # 业务：旧版无时区时间按东八区解释，带偏移的时间尊重原值。
        stamp = """unixepoch(CASE WHEN substr({0}, 11) GLOB '*[Z+-]*'
                     THEN {0} ELSE {0} || '+08:00' END)"""
        approval_time = stamp.format("a.time")
        payment_time = stamp.format(paid)
    else:
        owner = "r.state_json #>> '{invoice_input,employee_id}'"
        payer = "r.state_json #>> '{payment,actor}'"
        paid = "r.state_json #>> '{payment,time}'"
        approval_time = "floor(extract(epoch FROM a.time))::bigint"
        local = f"""CASE WHEN substring({paid}, 11) ~ '[Z+-]' THEN {paid}
                    ELSE ({paid}) || '+08:00' END"""
        payment_time = f"""CASE WHEN pg_input_is_valid(({local}), 'timestamptz')
                         THEN floor(extract(epoch FROM ({local})::timestamptz))::bigint END"""

    predicates, values = [], []
    for key, condition in (("start", "stamp >= ?"), ("end", "stamp < ?"), ("actor", "actor = ?"),
                           ("target", "target = ? AND action NOT IN ('department.create','department.rename','department.disable',"
                                      "'policy.draft','policy.publish','policy.restore')"),
                           ("action", "action = ?"), ("result", "result = ?")):
        if filters.get(key) is not None:
            predicates.append(condition)
            values.append(filters[key])
    where = " AND ".join(predicates) or "1=1"
    # 业务：按事件语义区分系统身份和同名工号。在筛选和分页前分开，不能用当前员工表猜历史身份。
    # 作用：总数和页数据共用一次语句快照。来源和原始主键解决同秒并列，不依赖插入顺序。
    sql = f"""
        WITH events AS (
            SELECT occurred_at AS stamp, 'auth' AS source, event_id AS seq,
                   CASE WHEN action = 'admin.init' AND actor = 'local-cli' THEN '@local-cli'
                        WHEN actor = 'anonymous' AND ((action = 'login' AND result <> 'success')
                             OR (action = 'access' AND substr(summary, length(summary) - 3) = ' 401')) THEN '@anonymous'
                        ELSE actor END AS actor,
                   CASE WHEN target = 'unknown' AND action IN ('login','sessions.revoke')
                             AND result IN ('failed','limited') AND summary <> '账号状态已变更' THEN NULL
                        WHEN target = '@employee:unknown' AND action = 'login' THEN 'unknown'
                        ELSE target END AS target,
                   action, result, summary, NULL AS bill
              FROM auth_audit
            UNION ALL
            SELECT {approval_time}, 'record', CAST(a.id AS TEXT), a.actor, {owner},
                   CASE WHEN a.decision = 'pay' THEN 'pay'
                        WHEN a.decision = 'return' THEN 'return'
                        WHEN a.decision = 'void' THEN 'void'
                        WHEN a.role = '总经理' THEN 'approve.final'
                        WHEN a.role = '直属上级' THEN 'approve.review'
                        ELSE 'approve' END,
                   'success', '', a.request_id
              FROM approval_records a LEFT JOIN requests r ON r.request_id = a.request_id
             WHERE a.decision IN ('approve','return','void','pay')
            UNION ALL
            SELECT {payment_time}, 'payment', r.request_id, {payer}, {owner},
                   'pay', 'success', '', r.request_id
              FROM requests r WHERE r.status = 'paid' AND {paid} IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM approval_records a
                                WHERE a.request_id = r.request_id AND a.decision = 'pay')
        ), matches AS (SELECT * FROM events WHERE {where}),
        page AS (SELECT * FROM matches ORDER BY stamp DESC NULLS LAST, source, seq DESC LIMIT ? OFFSET ?)
        SELECT totals.total, page.stamp, page.source, page.action, page.result, page.summary, page.bill,
               CASE WHEN page.actor IN ('@anonymous','@local-cli','system') THEN page.actor ELSE op.id END AS actor,
               CASE WHEN page.action IN ('department.create','department.rename','department.disable','dashboard.export')
                          OR page.action IN ('policy.draft','policy.publish','policy.restore')
                          OR (page.action = 'access' AND substr(page.target,1,1) = '/') THEN page.target
                    ELSE obj.id END AS target
          FROM (SELECT COUNT(*) AS total FROM matches) totals LEFT JOIN page ON TRUE
          LEFT JOIN employees op ON op.id = page.actor
          LEFT JOIN employees obj ON obj.id = page.target
         ORDER BY page.stamp DESC NULLS LAST, page.source, page.seq DESC
    """
    rows = execute(sql, (*values, limit, offset)).fetchall()
    return rows[0]["total"], [dict(row) for row in rows if row["source"]]
