{{ config(
    materialized='table', 
    tags=[
        'source.alpaca',
        'level.mart',
        'engine.duckdb',
    ],
) }}

-- Distinct assets for the UI ticker & asset_type selectors.
select
    symbol,
    name,
    exchange,
    case
        when regexp_matches(upper(coalesce(name, '')), 'ETF|\bETC\b|\bETN\b|TRUST|FUND')
            then 'ETF'
        else coalesce(asset_class, 'Other')
    end as asset_type
from read_parquet('{{ var("stage_dir", "/tmp/dbt/stage") }}/tickers.parquet')
order by symbol
