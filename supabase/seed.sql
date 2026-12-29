-- =============================================================================
-- Canonical item catalog. Seeded per vertical so each customer starts with a
-- workable set of items — they add only what's missing for their location.
-- =============================================================================

-- ----- HOMELESS SHELTER ---------------------------------------------------

insert into canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure) values
  ('Toothbrush',         '{toothbrushes}',                       'homeless_shelter', 'hygiene',          'each'),
  ('Toothpaste',         '{}',                                   'homeless_shelter', 'hygiene',          'tube'),
  ('Bar Soap',           '{soap}',                               'homeless_shelter', 'hygiene',          'bar'),
  ('Shampoo Bottle',     '{shampoo}',                            'homeless_shelter', 'hygiene',          'bottle'),
  ('Conditioner Bottle', '{conditioner}',                        'homeless_shelter', 'hygiene',          'bottle'),
  ('Deodorant Stick',    '{deodorant}',                          'homeless_shelter', 'hygiene',          'each'),
  ('Disposable Razor',   '{razor,razors}',                       'homeless_shelter', 'hygiene',          'each'),
  ('Feminine Pads',      '{pads,sanitary_pads}',                 'homeless_shelter', 'hygiene',          'pack'),
  ('Tampons',            '{}',                                   'homeless_shelter', 'hygiene',          'pack'),
  ('Lotion Bottle',      '{lotion}',                             'homeless_shelter', 'hygiene',          'bottle'),
  ('Hand Sanitizer',     '{sanitizer}',                          'homeless_shelter', 'hygiene',          'bottle'),

  ('Socks (new)',        '{socks}',                              'homeless_shelter', 'clothing',         'pair'),
  ('Underwear (new)',    '{underwear}',                          'homeless_shelter', 'clothing',         'each'),
  ('T-Shirt',            '{shirt,tee}',                          'homeless_shelter', 'clothing',         'each'),
  ('Pants',              '{}',                                   'homeless_shelter', 'clothing',         'each'),
  ('Jacket',             '{coat}',                               'homeless_shelter', 'clothing',         'each'),
  ('Blanket',            '{blankets}',                           'homeless_shelter', 'bedding',          'each'),
  ('Bed Sheet Set',      '{sheets}',                             'homeless_shelter', 'bedding',          'set'),
  ('Towel',              '{towels}',                             'homeless_shelter', 'bedding',          'each'),
  ('Sleeping Bag',       '{}',                                   'homeless_shelter', 'bedding',          'each'),

  ('Canned Soup',        '{}',                                   'homeless_shelter', 'food',             'can'),
  ('Canned Vegetables',  '{}',                                   'homeless_shelter', 'food',             'can'),
  ('Rice',               '{}',                                   'homeless_shelter', 'food',             'bag'),
  ('Pasta',              '{}',                                   'homeless_shelter', 'food',             'box'),
  ('Cereal',             '{}',                                   'homeless_shelter', 'food',             'box'),
  ('Peanut Butter',      '{}',                                   'homeless_shelter', 'food',             'jar'),
  ('Bottled Water',      '{water}',                              'homeless_shelter', 'food',             'bottle'),
  ('Granola Bar',        '{}',                                   'homeless_shelter', 'food',             'each'),

  ('Tylenol',            '{acetaminophen}',                      'homeless_shelter', 'medical',          'bottle'),
  ('Advil',              '{ibuprofen}',                          'homeless_shelter', 'medical',          'bottle'),
  ('Cold Medicine',      '{}',                                   'homeless_shelter', 'medical',          'box'),
  ('Bandages',           '{band-aids,bandaid}',                  'homeless_shelter', 'medical',          'box'),
  ('First Aid Kit',      '{}',                                   'homeless_shelter', 'medical',          'each'),

  ('Disinfectant Spray', '{}',                                   'homeless_shelter', 'cleaning',         'bottle'),
  ('Paper Towels',       '{}',                                   'homeless_shelter', 'cleaning',         'roll'),
  ('Trash Bags',         '{garbage_bags}',                       'homeless_shelter', 'cleaning',         'box'),
  ('Laundry Detergent',  '{detergent}',                          'homeless_shelter', 'cleaning',         'bottle'),

  ('Copy Paper',         '{}',                                   'homeless_shelter', 'office',           'ream'),
  ('AA Batteries',       '{batteries}',                          'homeless_shelter', 'office',           'pack');

-- ----- GROCERY STORE ------------------------------------------------------

insert into canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure) values
  ('Case of Canned Beans',   '{}',                              'grocery_store', 'canned_goods',      'case'),
  ('Case of Canned Tomatoes','{}',                              'grocery_store', 'canned_goods',      'case'),
  ('Bag of Rice (25 lb)',    '{}',                              'grocery_store', 'dry_goods',         'bag'),
  ('Pasta Cases',            '{}',                              'grocery_store', 'dry_goods',         'case'),
  ('Cereal Cases',           '{}',                              'grocery_store', 'dry_goods',         'case'),
  ('Bottled Water Cases',    '{}',                              'grocery_store', 'beverages',         'case'),
  ('Soda 12-pack',           '{}',                              'grocery_store', 'beverages',         'pack'),
  ('Milk Gallon',            '{}',                              'grocery_store', 'dairy',             'gallon'),
  ('Cheese Block',           '{}',                              'grocery_store', 'dairy',             'each'),
  ('Yogurt Pack',            '{}',                              'grocery_store', 'dairy',             'pack'),
  ('Frozen Dinners',         '{}',                              'grocery_store', 'frozen',            'each'),
  ('Paper Towel Cases',      '{}',                              'grocery_store', 'paper_goods',       'case'),
  ('Toilet Paper Cases',     '{}',                              'grocery_store', 'paper_goods',       'case'),
  ('Cleaning Spray',         '{}',                              'grocery_store', 'cleaning',          'bottle'),
  ('Receipt Paper Roll',     '{}',                              'grocery_store', 'front_of_house',    'roll'),
  ('Plastic Bags',           '{}',                              'grocery_store', 'front_of_house',    'box');

-- ----- PHARMACY -----------------------------------------------------------

insert into canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure) values
  ('Tylenol Bottle',         '{acetaminophen}',                 'pharmacy', 'OTC_pain_relief',   'bottle'),
  ('Advil Bottle',           '{ibuprofen}',                     'pharmacy', 'OTC_pain_relief',   'bottle'),
  ('Aspirin Bottle',         '{}',                              'pharmacy', 'OTC_pain_relief',   'bottle'),
  ('Cough Syrup',            '{}',                              'pharmacy', 'OTC_cough_cold',    'bottle'),
  ('Cold Medicine Box',      '{}',                              'pharmacy', 'OTC_cough_cold',    'box'),
  ('Multivitamin Bottle',    '{}',                              'pharmacy', 'OTC_vitamins',      'bottle'),
  ('Vitamin C Bottle',       '{}',                              'pharmacy', 'OTC_vitamins',      'bottle'),
  ('Bandages',               '{band-aids}',                     'pharmacy', 'OTC_first_aid',     'box'),
  ('Antiseptic Spray',       '{}',                              'pharmacy', 'OTC_first_aid',     'bottle'),
  ('Prescription Vials',     '{vials}',                         'pharmacy', 'dispensing_supply', 'each'),
  ('Vial Caps',              '{caps}',                          'pharmacy', 'dispensing_supply', 'each'),
  ('Prescription Labels',    '{labels}',                        'pharmacy', 'dispensing_supply', 'roll'),
  ('Nitrile Gloves',         '{gloves}',                        'pharmacy', 'dispensing_supply', 'box'),
  ('Alcohol Pads',           '{}',                              'pharmacy', 'dispensing_supply', 'box'),
  ('Pharmacy Bags',          '{}',                              'pharmacy', 'dispensing_supply', 'pack');

-- ----- FOOD BANK ----------------------------------------------------------

insert into canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure) values
  ('Canned Goods Pallet',    '{}',                              'food_bank', 'bulk_food',         'pallet'),
  ('Bag of Rice (50 lb)',    '{}',                              'food_bank', 'bulk_food',         'bag'),
  ('Bag of Flour (50 lb)',   '{}',                              'food_bank', 'bulk_food',         'bag'),
  ('Box of Cereal',          '{}',                              'food_bank', 'dry_goods',         'box'),
  ('Pasta Box',              '{}',                              'food_bank', 'dry_goods',         'box'),
  ('Peanut Butter Jar',      '{}',                              'food_bank', 'dry_goods',         'jar'),
  ('Milk Gallon',            '{}',                              'food_bank', 'perishable',        'gallon'),
  ('Eggs (dozen)',           '{}',                              'food_bank', 'perishable',        'dozen'),
  ('Bread Loaf',             '{}',                              'food_bank', 'perishable',        'loaf'),
  ('Baby Formula',           '{}',                              'food_bank', 'baby',              'can'),
  ('Diapers Pack',           '{}',                              'food_bank', 'baby',              'pack'),
  ('Soap Bar',               '{}',                              'food_bank', 'hygiene',           'bar'),
  ('Toothpaste Tube',        '{}',                              'food_bank', 'hygiene',           'tube');

-- ----- MEDICAL CLINIC -----------------------------------------------------

insert into canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure) values
  ('Nitrile Gloves Box',     '{}',                              'medical_clinic', 'PPE',           'box'),
  ('Surgical Mask Box',      '{}',                              'medical_clinic', 'PPE',           'box'),
  ('Gauze Pads',             '{}',                              'medical_clinic', 'wound_care',    'pack'),
  ('Medical Tape',           '{}',                              'medical_clinic', 'wound_care',    'roll'),
  ('Syringe (5cc)',          '{}',                              'medical_clinic', 'injectables',   'each'),
  ('Syringe (10cc)',         '{}',                              'medical_clinic', 'injectables',   'each'),
  ('Alcohol Pads',           '{}',                              'medical_clinic', 'consumables',   'box'),
  ('Tongue Depressors',      '{}',                              'medical_clinic', 'consumables',   'box'),
  ('Exam Gowns',             '{}',                              'medical_clinic', 'consumables',   'pack'),
  ('Tylenol',                '{acetaminophen}',                 'medical_clinic', 'OTC_meds',      'bottle'),
  ('Advil',                  '{ibuprofen}',                     'medical_clinic', 'OTC_meds',      'bottle');

-- ----- RESTAURANT ---------------------------------------------------------

insert into canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure) values
  ('Beef Case',              '{}',                              'restaurant', 'protein',           'case'),
  ('Chicken Case',           '{}',                              'restaurant', 'protein',           'case'),
  ('Salmon Filets',          '{}',                              'restaurant', 'protein',           'case'),
  ('Tomato Case',            '{}',                              'restaurant', 'produce',           'case'),
  ('Lettuce Case',           '{}',                              'restaurant', 'produce',           'case'),
  ('Onion Sack',             '{}',                              'restaurant', 'produce',           'sack'),
  ('Milk Gallon',            '{}',                              'restaurant', 'dairy',             'gallon'),
  ('Butter (1 lb)',          '{}',                              'restaurant', 'dairy',             'lb'),
  ('Cheese (5 lb block)',    '{}',                              'restaurant', 'dairy',             'each'),
  ('Flour (50 lb)',          '{}',                              'restaurant', 'dry_goods',         'bag'),
  ('Sugar (50 lb)',          '{}',                              'restaurant', 'dry_goods',         'bag'),
  ('Olive Oil (gallon)',     '{}',                              'restaurant', 'dry_goods',         'gallon'),
  ('Wine Bottle',            '{}',                              'restaurant', 'beverages',         'bottle'),
  ('Beer Case',              '{}',                              'restaurant', 'beverages',         'case'),
  ('Liquor Bottle',          '{}',                              'restaurant', 'beverages',         'bottle'),
  ('Takeout Containers',     '{}',                              'restaurant', 'packaging',         'pack'),
  ('Paper Napkins',          '{}',                              'restaurant', 'packaging',         'pack');

-- ----- OTHER --------------------------------------------------------------

insert into canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure) values
  ('Generic Item',           '{}',                              'other', 'general',                'each');
