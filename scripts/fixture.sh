#!/usr/bin/env bash
# Verification fixture (spec §7.1): a small C# + TS repo with a feature branch.
#   scripts/fixture.sh [DIR]   (default: a temp dir) — prints the repo path, then `differ files` output.
set -euo pipefail
DIR="${1:-$(mktemp -d)/shop}"
DIFFER="${DIFFER:-differ}"
rm -rf "$DIR" && mkdir -p "$DIR/web" && cd "$DIR"
git init -q -b main
git config user.email fixture@example.com && git config user.name Fixture

cat > Shop.csproj <<'EOF'
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net8.0</TargetFramework><OutputType>Library</OutputType></PropertyGroup>
</Project>
EOF
cat > Shop.slnx <<'EOF'
<Solution>
  <Project Path="Shop.csproj" />
</Solution>
EOF
cat > Cart.cs <<'EOF'
namespace Shop;

public interface IPriceCalculator
{
    decimal Price(CartItem item);
}

public record CartItem(string Sku, decimal UnitPrice, int Quantity);

public class SimpleCalculator : IPriceCalculator
{
    public decimal Price(CartItem item) => item.UnitPrice * item.Quantity;
}

public class Cart
{
    private readonly IPriceCalculator _calc;
    private readonly List<CartItem> _items = new();

    public Cart(IPriceCalculator calc) => _calc = calc;

    public void Add(CartItem item) => _items.Add(item);

    public decimal Total()
    {
        decimal sum = 0;
        foreach (var i in _items) sum += _calc.Price(i);
        return sum;
    }
}
EOF
cat > web/cart.ts <<'EOF'
export interface Item { sku: string; price: number; qty: number }

export function total(items: Item[]): number {
  return items.reduce((s, i) => s + i.price * i.qty, 0);
}

export const format = (n: number) => `$${n.toFixed(2)}`;
EOF
echo "obsolete" > Legacy.txt
git add -A && git commit -qm "initial"

git checkout -qb feature
sed -i.bak 's/return sum;/return Math.Round(sum, 2);/' Cart.cs && rm -f Cart.cs.bak
git rm -q Legacy.txt
git commit -qam "round totals, drop legacy"
echo "export const VERSION = 1;" > web/version.ts            # untracked new file
printf '\nexport function count(items: Item[]) { return items.length; }\n' >> web/cart.ts   # unstaged edit

echo "$DIR"
"$DIFFER" files "$DIR"
# Expected: D Legacy.txt, M Cart.cs, M web/cart.ts, A web/version.ts
