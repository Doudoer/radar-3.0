import { useState } from 'react';
import type { DonorVehicle, SalvagePart } from './data/salvageData';
import { Header } from './components/Header';
import { HeroSection } from './components/HeroSection';
import { PartsCatalogSection } from './components/PartsCatalogSection';
import { YardVehiclesSection } from './components/YardVehiclesSection';
import { PartRequestSection } from './components/PartRequestSection';
import { YardInfoAndFooter } from './components/YardInfoAndFooter';
import {
  PartDetailModal,
  PartsCartDrawer,
  PullRequestModal,
  type CartItem,
} from './components/DrawersAndModals';

export default function App() {
  const [cartItems, setCartItems] = useState<CartItem[]>([]);
  const [cartOpen, setCartOpen] = useState(false);
  const [inspectedPart, setInspectedPart] = useState<SalvagePart | null>(null);
  const [pullVehicle, setPullVehicle] = useState<DonorVehicle | null>(null);
  const [justAddedId, setJustAddedId] = useState<string | null>(null);

  const cartCount = cartItems.reduce((sum, item) => sum + item.quantity, 0);

  function scrollToSection(id: string) {
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function handleAddToCart(part: SalvagePart) {
    setCartItems((prev) => {
      const existing = prev.find((item) => item.part.id === part.id);
      if (existing) {
        return prev.map((item) =>
          item.part.id === part.id
            ? { ...item, quantity: Math.min(part.stockQty, item.quantity + 1) }
            : item
        );
      }
      return [...prev, { part, quantity: 1 }];
    });

    setJustAddedId(part.id);
    window.setTimeout(() => {
      setJustAddedId((curr) => (curr === part.id ? null : curr));
    }, 1400);
  }

  function handleUpdateQty(partId: string, delta: number) {
    setCartItems((prev) =>
      prev
        .map((item) => {
          if (item.part.id !== partId) return item;
          const nextQty = Math.min(item.part.stockQty, item.quantity + delta);
          return { ...item, quantity: nextQty };
        })
        .filter((item) => item.quantity > 0)
    );
  }

  function handleRemoveItem(partId: string) {
    setCartItems((prev) => prev.filter((item) => item.part.id !== partId));
  }

  return (
    <div className="min-h-screen bg-[#12100F] text-[#F5F3F1]">
      <Header cartCount={cartCount} onOpenCart={() => setCartOpen(true)} />

      <main>
        <HeroSection
          onBrowseParts={() => scrollToSection('parts')}
          onJumpToPartRequest={() => scrollToSection('part-request')}
        />

        <PartsCatalogSection
          onInspectPart={(part) => setInspectedPart(part)}
          onAddToCart={handleAddToCart}
          justAddedId={justAddedId}
        />

        <YardVehiclesSection onRequestPull={(vehicle) => setPullVehicle(vehicle)} />

        <PartRequestSection />

        <YardInfoAndFooter />
      </main>

      <PartDetailModal
        part={inspectedPart}
        onClose={() => setInspectedPart(null)}
        onAddToCart={handleAddToCart}
      />

      <PullRequestModal
        key={pullVehicle?.id ?? 'none'}
        vehicle={pullVehicle}
        onClose={() => setPullVehicle(null)}
      />

      <PartsCartDrawer
        open={cartOpen}
        items={cartItems}
        onClose={() => setCartOpen(false)}
        onUpdateQty={handleUpdateQty}
        onRemoveItem={handleRemoveItem}
        onClearCart={() => setCartItems([])}
      />
    </div>
  );
}
