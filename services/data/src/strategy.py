from dataclasses import dataclass
from datetime import date
from typing import Any, Literal

Action = Literal["buy", "sell", "hold"]


@dataclass(frozen=True)
class Decision:
    action: Action
    sma_trend: float | None
    sma_trend_prev: float | None
    sma_exit: float | None
    trend_ok: bool
    pullback_ok: bool
    reason: str


def decide(
    closes: list[float],
    last: float,
    in_position: bool,
    trend_window: int = 200,
    exit_window: int = 5,
    down_days: int = 3,
) -> Decision:
    """Long-only Scherman pattern. `closes` are completed sessions, oldest first. `last` is today's close proxy."""
    if trend_window < 2 or exit_window < 2 or down_days < 2:
        raise ValueError("windows must be >= 2")
    if (
        len(closes) < trend_window
        or len(closes) < down_days
        or len(closes) < exit_window - 1
    ):
        return Decision("hold", None, None, None, False, False, "insufficient_history")

    sma_trend = _mean(closes[-(trend_window - 1) :] + [last])
    sma_trend_prev = _mean(closes[-trend_window:])
    sma_exit = _mean(closes[-(exit_window - 1) :] + [last])
    trend_ok = sma_trend > sma_trend_prev
    pullback_ok = _pullback(closes, last, down_days)

    if in_position:
        if last > sma_exit:
            return Decision(
                "sell",
                sma_trend,
                sma_trend_prev,
                sma_exit,
                trend_ok,
                pullback_ok,
                "above_sma_exit",
            )
        return Decision(
            "hold",
            sma_trend,
            sma_trend_prev,
            sma_exit,
            trend_ok,
            pullback_ok,
            "in_position",
        )
    if trend_ok and pullback_ok:
        return Decision(
            "buy",
            sma_trend,
            sma_trend_prev,
            sma_exit,
            trend_ok,
            pullback_ok,
            "trend_and_pullback",
        )
    if not trend_ok:
        return Decision(
            "hold",
            sma_trend,
            sma_trend_prev,
            sma_exit,
            trend_ok,
            pullback_ok,
            "trend_off",
        )
    return Decision(
        "hold",
        sma_trend,
        sma_trend_prev,
        sma_exit,
        trend_ok,
        pullback_ok,
        "no_pullback",
    )


def replay(
    bars: list[dict[str, Any]],
    today: date,
    trend_window: int = 200,
    exit_window: int = 5,
    down_days: int = 3,
) -> list[dict[str, Any]]:
    """Simulated buys and sells over daily bars, oldest first. Bars dated today or later are ignored.

    Each bar needs time, bar_date, and close. The official close stands in for the last trade,
    and the fill is assumed at that same close.
    """
    signals: list[dict[str, Any]] = []
    closes: list[float] = []
    in_position = False
    for bar in bars:
        if bar["bar_date"] >= today:
            break
        close = bar["close"]
        decision = decide(
            closes, close, in_position, trend_window, exit_window, down_days
        )
        closes.append(close)
        if decision.action == "hold":
            continue
        in_position = decision.action == "buy"
        signals.append(
            {
                "time": bar["time"],
                "bar_date": bar["bar_date"],
                "action": decision.action,
                "price": close,
                "sma_trend": decision.sma_trend,
                "sma_trend_prev": decision.sma_trend_prev,
                "sma_exit": decision.sma_exit,
                "reason": decision.reason,
            }
        )
    return signals


def _pullback(closes: list[float], last: float, down_days: int) -> bool:
    if last >= closes[-1]:
        return False
    for i in range(1, down_days):
        if closes[-i] >= closes[-(i + 1)]:
            return False
    return True


def _mean(values: list[float]) -> float:
    return sum(values) / len(values)
