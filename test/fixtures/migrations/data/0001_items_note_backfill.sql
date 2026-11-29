-- At most 10 rows per batch; the runner repeats it until no row changes.
update items set note = upper(label)
where id in (select id from items where note is null order by id limit 10);
