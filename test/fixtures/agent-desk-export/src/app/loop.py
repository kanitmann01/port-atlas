STEP_ORDER_DESKCHECK = 100
STEPS = []


def register_step(step):
    STEPS.append(step)


register_step(Step(name="deskcheck", order=STEP_ORDER_DESKCHECK))
register_step(Step(name="update", order=800))
