from dataclasses import dataclass


@dataclass(frozen=True)
class Route:
    method: str
    path: str
    handler: str
    prefix: bool = False
    arg: str = "none"
    suffix: str = ""


GET_ROUTES = (
    Route("GET", "/", "_send_index"),
    Route("GET", "/inbox", "_send_inbox"),
    Route("GET", "/agents/templates/", "_agents_thumb", prefix=True, arg="rest"),
    Route("GET", "/agents/templates/thumb", "_agents_thumb_file"),
)

POST_ROUTES = (
    Route("POST", "/api/inbox/snooze", "_inbox_snooze"),
)
