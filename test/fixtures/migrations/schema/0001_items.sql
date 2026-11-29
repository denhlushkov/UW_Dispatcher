create table items (id int primary key, label text not null);
insert into items select g, 'item ' || g from generate_series(1, 25) g;
