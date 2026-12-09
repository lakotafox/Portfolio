-- NYSE early closes 1992-2027: the table early_close(d DATE, close_min INTEGER) of New York dates and the New York minute
-- of day the regular session closed (780 = 13:00). The SAME list as src/backtest-beast/data/nyse-calendar.js (rules,
-- sources and the check against the minute store are documented there); bun test checks that the two agree.
-- Run first on the build database by convert-minute.ps1 and rebuild-minute-daily.ps1.
CREATE OR REPLACE TABLE early_close AS SELECT d, close_min FROM (VALUES
  (DATE '1992-11-27', 840), (DATE '1992-12-24', 840), (DATE '1993-11-26', 780), (DATE '1994-02-11', 870),
  (DATE '1994-11-25', 780), (DATE '1995-07-03', 780), (DATE '1995-11-24', 780), (DATE '1996-01-08', 840),
  (DATE '1996-07-05', 780), (DATE '1996-11-29', 780), (DATE '1996-12-24', 780), (DATE '1997-07-03', 780),
  (DATE '1997-10-27', 930), (DATE '1997-11-28', 780), (DATE '1997-12-24', 780), (DATE '1997-12-26', 780),
  (DATE '1998-11-27', 780), (DATE '1998-12-24', 780), (DATE '1999-11-26', 780), (DATE '1999-12-31', 780),
  (DATE '2000-07-03', 780), (DATE '2000-11-24', 780), (DATE '2001-07-03', 780), (DATE '2001-11-23', 780),
  (DATE '2001-12-24', 780), (DATE '2002-07-05', 780), (DATE '2002-11-29', 780), (DATE '2002-12-24', 780),
  (DATE '2003-07-03', 780), (DATE '2003-11-28', 780), (DATE '2003-12-24', 780), (DATE '2003-12-26', 780),
  (DATE '2004-11-26', 780), (DATE '2005-11-25', 780), (DATE '2006-07-03', 780), (DATE '2006-11-24', 780),
  (DATE '2007-07-03', 780), (DATE '2007-11-23', 780), (DATE '2007-12-24', 780), (DATE '2008-07-03', 780),
  (DATE '2008-11-28', 780), (DATE '2008-12-24', 780), (DATE '2009-11-27', 780), (DATE '2009-12-24', 780),
  (DATE '2010-11-26', 780), (DATE '2011-11-25', 780), (DATE '2012-07-03', 780), (DATE '2012-11-23', 780),
  (DATE '2012-12-24', 780), (DATE '2013-07-03', 780), (DATE '2013-11-29', 780), (DATE '2013-12-24', 780),
  (DATE '2014-07-03', 780), (DATE '2014-11-28', 780), (DATE '2014-12-24', 780), (DATE '2015-11-27', 780),
  (DATE '2015-12-24', 780), (DATE '2016-11-25', 780), (DATE '2017-07-03', 780), (DATE '2017-11-24', 780),
  (DATE '2018-07-03', 780), (DATE '2018-11-23', 780), (DATE '2018-12-24', 780), (DATE '2019-07-03', 780),
  (DATE '2019-11-29', 780), (DATE '2019-12-24', 780), (DATE '2020-11-27', 780), (DATE '2020-12-24', 780),
  (DATE '2021-11-26', 780), (DATE '2022-11-25', 780), (DATE '2023-07-03', 780), (DATE '2023-11-24', 780),
  (DATE '2024-07-03', 780), (DATE '2024-11-29', 780), (DATE '2024-12-24', 780), (DATE '2025-07-03', 780),
  (DATE '2025-11-28', 780), (DATE '2025-12-24', 780), (DATE '2026-11-27', 780), (DATE '2026-12-24', 780),
  (DATE '2027-11-26', 780)
) t(d, close_min);
