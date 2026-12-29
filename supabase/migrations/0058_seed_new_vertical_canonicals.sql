-- =============================================================================
-- 0058_seed_new_vertical_canonicals
--
-- Verticals merged in by 0042 (nursing_home, hardware, nonprofit, it) had
-- no canonical_items rows. Every typed inventory add bounced with
-- "couldn't match" because the lookup table was empty for those orgs.
-- Seeds a starter set per vertical so the matcher has something to hit;
-- the API auto-creates a canonical on miss too, so this is just to avoid
-- catalog fragmentation on the common items.
-- =============================================================================

insert into public.canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure) values
  -- nursing_home
  ('Adult Diapers', array['diapers','briefs','incontinence briefs'], 'nursing_home', 'hygiene', 'pack'),
  ('Disposable Gloves', array['gloves','nitrile gloves','exam gloves'], 'nursing_home', 'ppe', 'box'),
  ('Bed Pads', array['underpads','chux','bed pads'], 'nursing_home', 'hygiene', 'pack'),
  ('Wipes', array['wet wipes','adult wipes','flushable wipes'], 'nursing_home', 'hygiene', 'pack'),
  ('Bottled Water', array['water','drinking water','bottle water'], 'nursing_home', 'food', 'case'),
  ('Disinfectant Wipes', array['clorox wipes','sanitizing wipes','disinfecting wipes'], 'nursing_home', 'cleaning', 'box'),
  ('Hand Sanitizer', array['sanitizer','hand sanitizer','purell'], 'nursing_home', 'hygiene', 'bottle'),
  ('Surgical Masks', array['masks','face masks','procedure masks'], 'nursing_home', 'ppe', 'box'),
  ('Toilet Paper', array['tp','toilet tissue'], 'nursing_home', 'hygiene', 'case'),
  ('Paper Towels', array['paper towel','towels'], 'nursing_home', 'cleaning', 'case'),
  ('Tylenol', array['acetaminophen'], 'nursing_home', 'meds', 'bottle'),
  ('Ibuprofen', array['advil','motrin'], 'nursing_home', 'meds', 'bottle'),
  ('Gauze Pads', array['gauze','4x4 gauze'], 'nursing_home', 'meds', 'pack'),
  ('Bandages', array['band-aids','adhesive bandages'], 'nursing_home', 'meds', 'box'),
  ('Bed Sheets', array['sheets','linens'], 'nursing_home', 'linens', 'each'),
  ('Pillowcases', array['pillow cases'], 'nursing_home', 'linens', 'each'),
  ('Towels', array['bath towels','wash cloths'], 'nursing_home', 'linens', 'each'),
  ('Disposable Cups', array['cups','paper cups'], 'nursing_home', 'food', 'pack'),
  ('Ensure', array['nutrition shake','meal replacement'], 'nursing_home', 'food', 'case'),
  ('Thickening Powder', array['thickener','thick-it'], 'nursing_home', 'food', 'container'),

  -- hardware
  ('Screws', array['wood screws','machine screws'], 'hardware', 'fasteners', 'box'),
  ('Nails', array['common nails','finishing nails'], 'hardware', 'fasteners', 'box'),
  ('Bolts', array['hex bolts','carriage bolts'], 'hardware', 'fasteners', 'box'),
  ('Drill Bits', array['drill bit set'], 'hardware', 'tools', 'set'),
  ('Duct Tape', array['duck tape'], 'hardware', 'supplies', 'roll'),
  ('Electrical Tape', array['electric tape'], 'hardware', 'supplies', 'roll'),
  ('PVC Pipe', array['pvc'], 'hardware', 'plumbing', 'each'),
  ('Pipe Fittings', array['fittings'], 'hardware', 'plumbing', 'each'),
  ('Caulk', array['silicone caulk','sealant'], 'hardware', 'supplies', 'tube'),
  ('Wire Nuts', array['wire connectors'], 'hardware', 'electrical', 'box'),
  ('Extension Cord', array['power cord','ext cord'], 'hardware', 'electrical', 'each'),
  ('Batteries AA', array['aa batteries'], 'hardware', 'electrical', 'pack'),
  ('Light Bulbs', array['led bulbs','bulbs'], 'hardware', 'electrical', 'pack'),
  ('Paint', array['interior paint','wall paint'], 'hardware', 'paint', 'gallon'),
  ('Paint Brushes', array['brushes'], 'hardware', 'paint', 'each'),

  -- nonprofit
  ('Toothbrush', array['toothbrushes'], 'nonprofit', 'hygiene', 'each'),
  ('Toothpaste', array['toothpaste'], 'nonprofit', 'hygiene', 'tube'),
  ('Soap', array['bar soap','hand soap'], 'nonprofit', 'hygiene', 'bar'),
  ('Shampoo', array['shampoo bottle'], 'nonprofit', 'hygiene', 'bottle'),
  ('Conditioner', array['conditioner bottle'], 'nonprofit', 'hygiene', 'bottle'),
  ('Deodorant', array['stick deodorant'], 'nonprofit', 'hygiene', 'each'),
  ('Razor', array['razors','disposable razor'], 'nonprofit', 'hygiene', 'pack'),
  ('Feminine Pads', array['sanitary pads','pads'], 'nonprofit', 'hygiene', 'pack'),
  ('Tampons', array['feminine tampons'], 'nonprofit', 'hygiene', 'box'),
  ('Diapers', array['baby diapers'], 'nonprofit', 'hygiene', 'pack'),
  ('Baby Wipes', array['wipes'], 'nonprofit', 'hygiene', 'pack'),
  ('Canned Soup', array['soup','soup cans'], 'nonprofit', 'food', 'can'),
  ('Canned Beans', array['beans'], 'nonprofit', 'food', 'can'),
  ('Pasta', array['spaghetti','noodles'], 'nonprofit', 'food', 'box'),
  ('Rice', array['white rice','brown rice'], 'nonprofit', 'food', 'bag'),
  ('Peanut Butter', array['pb'], 'nonprofit', 'food', 'jar'),
  ('Bottled Water', array['water','drinking water'], 'nonprofit', 'food', 'case'),
  ('Blankets', array['blanket','wool blanket'], 'nonprofit', 'linens', 'each'),
  ('Towels', array['bath towels'], 'nonprofit', 'linens', 'each'),
  ('Socks', array['sock pairs'], 'nonprofit', 'clothing', 'pair'),
  ('Underwear', array['undergarments'], 'nonprofit', 'clothing', 'pack'),

  -- it
  ('Laptop', array['laptops','notebook'], 'it', 'hardware', 'each'),
  ('Desktop Computer', array['desktop','pc'], 'it', 'hardware', 'each'),
  ('Monitor', array['display','monitors'], 'it', 'hardware', 'each'),
  ('Keyboard', array['keyboards'], 'it', 'peripherals', 'each'),
  ('Mouse', array['mice','wireless mouse'], 'it', 'peripherals', 'each'),
  ('USB Cable', array['usb cord','usb-c cable'], 'it', 'cables', 'each'),
  ('HDMI Cable', array['hdmi cord'], 'it', 'cables', 'each'),
  ('Ethernet Cable', array['cat6 cable','network cable'], 'it', 'cables', 'each'),
  ('Power Adapter', array['ac adapter','charger'], 'it', 'accessories', 'each'),
  ('Docking Station', array['dock','usb dock'], 'it', 'accessories', 'each'),
  ('Webcam', array['web camera'], 'it', 'peripherals', 'each'),
  ('Headset', array['headphones'], 'it', 'peripherals', 'each'),
  ('External Drive', array['external hard drive','ssd'], 'it', 'storage', 'each'),
  ('USB Drive', array['flash drive','thumb drive'], 'it', 'storage', 'each'),
  ('Toner Cartridge', array['toner','printer toner'], 'it', 'supplies', 'each'),
  ('Printer Paper', array['paper','copy paper'], 'it', 'supplies', 'case'),
  ('Network Switch', array['switch'], 'it', 'networking', 'each'),
  ('Wireless Access Point', array['wifi ap','access point'], 'it', 'networking', 'each')
on conflict do nothing;
