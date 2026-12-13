// SQL fragment for "this month" / "last month" / "all" filters on a date column
function periodClause(period, col = "P.PaymentDate") {
  const first = "DATEFROMPARTS(YEAR(GETDATE()), MONTH(GETDATE()), 1)";
  if (period === "all") return "1=1";
  if (period === "lastMonth") return `${col} >= DATEADD(MONTH, -1, ${first}) AND ${col} < ${first}`;
  return `${col} >= ${first}`; // thisMonth (default)
}
module.exports = { periodClause };
