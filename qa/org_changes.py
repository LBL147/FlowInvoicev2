"""在隔离业务批次中通过真实存储临时调岗，退出时恢复原值。"""
from contextlib import contextmanager


@contextmanager
def edit_employee(storage, employee_id, **changes):
    """让测试中的所有请求立即读到调岗后的员工。"""
    before = storage.get_employee(employee_id)
    storage.update_employee({**before, **changes})
    try:
        yield
    finally:
        storage.update_employee(before)


@contextmanager
def assign_approver(storage, role, employee_id):
    """临时调整岗位，不影响同批其他审批和付款用例。"""
    before = storage.get_approver_id(role)
    storage.set_approver(role, employee_id)
    try:
        yield
    finally:
        storage.set_approver(role, before)
