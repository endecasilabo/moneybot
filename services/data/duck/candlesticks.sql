select
    timeframe,
    symbol,
    cast(`open` as float64) as `open`,
    cast(high as float64) as high,
    cast(low as float64) as low,
    cast(close as float64) as close,
    cast(volume as float64) as volume,
    unix_seconds(ts) as `time`
from intermediate.int_candlesticks
where
    timeframe != '1H'
    or bar_date >= date_sub(current_date(), interval 90 day)
