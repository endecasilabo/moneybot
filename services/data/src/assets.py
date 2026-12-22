from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

from alpaca.trading.client import TradingClient
from alpaca.trading.enums import AssetClass
from alpaca.trading.requests import GetAssetsRequest
from google.cloud.bigquery import Client

from src.db import DB


class Assets:
    """Writes one ext_asset row for one symbol: Alpaca's asset details as of this run.

    The schema file decides which columns are written. Rows are appended, never updated.
    """

    def __init__(self, symbol: str, table: str, schema: str) -> None:
        self.symbol = symbol
        self.table = table
        self.columns = DB.parse_schema(schema)
        self.checked_at = datetime.now(UTC)

    def collect(self, client: Client, key: str, secret: str) -> int:
        """Read the asset from Alpaca and insert one row. Returns the row count, always 1."""
        # paper=False: this is the live account. The read is still GET-only.
        # raw_data=True skips alpaca-py enum validation, which rejects newly added exchanges like TXSE.
        asset = TradingClient(key, secret, paper=False, raw_data=True).get_asset(
            self.symbol
        )
        row = tuple(self.value(column, asset) for column in self.columns)
        DB.insert(client, self.table, self.columns, [row])
        return 1

    @classmethod
    def collect_many(
        cls,
        symbols: list[str],
        table: str,
        schema: str,
        client: Client,
        key: str,
        secret: str,
    ) -> int:
        """Fetch all US equities from Alpaca in one call, filter to symbols, and batch-insert."""
        columns = DB.parse_schema(schema)
        checked_at = datetime.now(UTC)
        all_assets = TradingClient(
            key, secret, paper=False, raw_data=True
        ).get_all_assets(GetAssetsRequest(asset_class=AssetClass.US_EQUITY))
        by_symbol = {a["symbol"]: a for a in all_assets}
        rows: list[tuple[Any, ...]] = []
        for symbol in symbols:
            asset = by_symbol.get(symbol)
            if asset is None:
                continue
            item = cls(symbol, table, schema)
            item.checked_at = checked_at
            rows.append(tuple(item.value(column, asset) for column in columns))
        DB.insert(client, table, columns, rows)
        return len(rows)

    def value(self, column: dict[str, Any], asset: dict[str, Any]) -> Any:
        """Value of one column. The job fills id, symbol, and checked_at. Alpaca fills the rest by name."""
        name = str(column["name"])
        if name == "id":
            return uuid4()
        if name == "symbol":
            return self.symbol
        if name == "checked_at":
            return self.checked_at
        # Alpaca's raw /v2/assets JSON uses "class" where our schema uses "asset_class".
        return asset["class" if name == "asset_class" else name]
