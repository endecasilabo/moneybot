select
    symbol,
    name,
    exchange,
    asset_class
from ext_asset
qualify row_number() over (partition by symbol order by checked_at desc) = 1
