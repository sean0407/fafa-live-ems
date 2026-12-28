-- 級距與加購的價格調整（暫定），和 packages/core 的 pricing.ts 同一份金額；折扣規則不變。
-- 已經成立的訂單金額存在 orders 裡，不受影響。
--
-- 回滾：把 price_tiers.price 與 app.order_price 換回 20261221000019 的版本，並部署同一套價格的程式。

update public.price_tiers t set price = v.price
from (values ('t100', 34000), ('t300', 64000), ('t500', 94000),
             ('t1000', 144000), ('t2000', 214000), ('t3000', 294000)) as v(key, price)
where t.key = v.key;

-- 同 20261221000019，只改加購的價格
create or replace function app.order_price(p_tier text, p_addons text[], p_org_discount text, p_at timestamptz)
returns table (base_price integer, discount text, rate numeric, session_fee integer, addon_total integer, total integer, addons text[])
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_price integer;
  v_rate numeric := 1;
  v_kind text;
  v_org numeric := case p_org_discount when 'five' then 0.8 when 'ten' then 0.7 else 1 end;
  v_addons text[];
  v_addon_total integer;
begin
  select t.price into v_price from public.price_tiers t where t.key = p_tier;
  if v_price is null then raise exception 'fafa:bad_tier'; end if;
  if p_at < timestamptz '2027-04-01 00:00:00+08' then v_rate := 0.8; v_kind := 'early'; end if;
  if v_org < v_rate then v_rate := v_org; v_kind := p_org_discount; end if;
  select coalesce(array_agg(k order by o), '{}'), coalesce(sum(p), 0)::integer into v_addons, v_addon_total
    from (values ('setup', 15000, 1), ('remote', 30000, 2), ('onsite', 75000, 3)) as a(k, p, o)
    where k = any(coalesce(p_addons, '{}'));
  return query select v_price, v_kind, v_rate, round(v_price * v_rate)::integer, v_addon_total,
                      round(v_price * v_rate)::integer + v_addon_total, v_addons;
end $$;
