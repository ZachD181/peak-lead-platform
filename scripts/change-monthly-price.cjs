const TARGET_AMOUNT=2999;
const LOOKUP_KEY='peak_standard_usd_monthly_2999_v1';
const INTRO_COUPON='peak_intro_99x2_first10_v1';
const idOf=value=>typeof value==='string'?value:value?.id;
function validatePrice(price,productId){if(!price.active||price.currency!=='usd'||price.unit_amount!==TARGET_AMOUNT||price.recurring?.interval!=='month'||price.recurring.interval_count!==1||idOf(price.product)!==productId)throw Error('Target price does not match USD 29.99 monthly for the existing Peak product.');}
async function changeMonthlyPrice(stripe,oldPriceId,{apply=false,createPrice=false}={}){
 const old=await stripe.prices.retrieve(oldPriceId),productId=idOf(old.product);
 if(!productId||old.currency!=='usd'||old.recurring?.interval!=='month'||old.recurring.interval_count!==1)throw Error('Configured Peak price must be monthly USD.');
 const found=await stripe.prices.list({lookup_keys:[LOOKUP_KEY],limit:10});let target=found.data[0];
 if(!target&&(apply||createPrice))target=await stripe.prices.create({product:productId,currency:'usd',unit_amount:TARGET_AMOUNT,recurring:{interval:'month',interval_count:1},lookup_key:LOOKUP_KEY,nickname:'Peak Standard — $29.99/month'},{idempotencyKey:LOOKUP_KEY});
 if(target)validatePrice(target,productId);
 const report={targetPriceId:target?.id||null,amount:TARGET_AMOUNT,currency:'usd',eligible:0,updated:0,alreadyCurrent:0,skipped:0,expiredCheckouts:0,manualReview:[]};
 for await(const sub of stripe.subscriptions.list({status:'all',limit:100,expand:['data.discounts']})){
  if(['canceled','incomplete_expired'].includes(sub.status))continue;
  const items=sub.items.data,peak=items.filter(item=>idOf(item.price.product)===productId);if(!peak.length)continue;
  if(items.length!==1||peak[0].quantity!==1||sub.schedule||sub.pending_update||peak[0].discounts?.length){report.skipped++;report.manualReview.push(sub.id);continue;}
  const item=peak[0];if(item.price.currency!=='usd'||item.price.recurring?.interval!=='month'||item.price.recurring.interval_count!==1||item.price.unit_amount<TARGET_AMOUNT){report.skipped++;report.manualReview.push(sub.id);continue;}
  const discounts=sub.discounts||[];
  if(discounts.some(d=>typeof d==='string'))throw Error('Subscription discounts were not expanded.');
  const intro=discounts.some(d=>idOf(d.source?.coupon||d.coupon)===INTRO_COUPON);
  if(item.price.id===target?.id&&!intro){report.alreadyCurrent++;continue;}
  report.eligible++;
  if(apply){
   const beforeEnd=item.current_period_end||sub.current_period_end,beforeTrial=sub.trial_end,beforeCancel=sub.cancel_at_period_end;
   const params={items:[{id:item.id,price:target.id,quantity:1}],proration_behavior:'none',billing_cycle_anchor:'unchanged',...(intro?{discounts:discounts.filter(d=>idOf(d.source?.coupon||d.coupon)!==INTRO_COUPON).map(d=>({discount:d.id}))}:{}),metadata:{peak_price_change:'usd_2999_monthly_2026_12_04'}};
   const after=await stripe.subscriptions.update(sub.id,params,{idempotencyKey:LOOKUP_KEY+'-'+sub.id});
   if((after.items.data[0].current_period_end||after.current_period_end)!==beforeEnd||after.trial_end!==beforeTrial||after.cancel_at_period_end!==beforeCancel||after.items.data[0].price.id!==target.id)throw Error('Post-update subscription verification failed.');
   report.updated++;
  }
 }
 if(apply){
  for await(const session of stripe.checkout.sessions.list({status:'open',limit:100})){
   if(session.mode!=='subscription'||!session.metadata?.clientId)continue;
   const lines=await stripe.checkout.sessions.listLineItems(session.id,{limit:100});
   if(lines.data.some(line=>idOf(line.price?.product)===productId&&line.price.id!==target.id)){await stripe.checkout.sessions.expire(session.id);report.expiredCheckouts++;}
  }
 }
 return report;
}
module.exports={changeMonthlyPrice,LOOKUP_KEY,TARGET_AMOUNT};
if(require.main===module){
 const apply=process.argv.includes('--apply'),createPrice=process.argv.includes('--create-price');
 if((apply||createPrice)&&process.env.VERCEL_ENV==='production'&&!process.argv.includes('--confirm-live-2999'))throw Error('Live writes require the explicit price-change confirmation flag.');
 const stripe=new(require('stripe'))(process.env.STRIPE_SECRET_KEY);
 changeMonthlyPrice(stripe,process.env.STRIPE_PRICE_ID,{apply,createPrice}).then(report=>console.log('PEAK_PRICE_CHANGE '+JSON.stringify(report))).catch(e=>{console.error('Price change failed:',e.message);process.exitCode=1;});
}
