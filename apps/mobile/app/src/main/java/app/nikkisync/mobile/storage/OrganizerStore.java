package app.nikkisync.mobile.storage;

import android.content.Context;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import app.nikkisync.mobile.model.Models.AssetSummary;
import app.nikkisync.mobile.model.Models.PairedServer;
import app.nikkisync.mobile.net.LibraryDelta;
import org.json.*;
import java.util.*;

/** User-owned pending intentions survive app/process restarts, independently of disposable thumbnail caches. */
public final class OrganizerStore extends SQLiteOpenHelper {
    // Existing readers order by this integer. Gaps let small edits keep other rows intact.
    private static final long POSITION_STEP=65536L;
    private static final String ACTIVE="state IN ('local','preparing','pending','confirming','queued','checking','executing','cancel_requested')";
    public record Entry(String id,AssetSummary asset,String state,String message,boolean batchVerified) {
        public Entry(String id,AssetSummary asset,String state,String message){this(id,asset,state,message,false);}
        public boolean pending(){return Set.of("local","preparing","pending","confirming","queued","checking").contains(state);}
    }
    public OrganizerStore(Context context){super(context.getApplicationContext(),"nikkisync-organizer.db",null,2);setWriteAheadLoggingEnabled(true);}
    public static String scope(PairedServer server){return server==null?"":server.serverId()+":"+server.tlsFingerprintSha256();}
    @Override public void onCreate(SQLiteDatabase db){
        db.execSQL("CREATE TABLE library(scope TEXT NOT NULL,asset_id TEXT NOT NULL,summary TEXT NOT NULL,snapshot_position INTEGER NOT NULL,PRIMARY KEY(scope,asset_id))");
        db.execSQL("CREATE TABLE deletions(id TEXT PRIMARY KEY,scope TEXT NOT NULL,asset_id TEXT NOT NULL,summary TEXT NOT NULL,state TEXT NOT NULL,message TEXT NOT NULL,created INTEGER NOT NULL,approval TEXT NOT NULL DEFAULT '')");
    }
    @Override public void onUpgrade(SQLiteDatabase db,int oldVersion,int newVersion){
        if(oldVersion==1&&newVersion==2){
            db.execSQL("ALTER TABLE library ADD COLUMN snapshot_position INTEGER NOT NULL DEFAULT 0");
            // v1 wrote the complete online snapshot in insertion order. Recover that
            // order while offline; do not rebuild chronology from nullable dates or IDs.
            db.execSQL("UPDATE library SET snapshot_position=rowid");
            return;
        }
        throw new IllegalStateException("Unsupported organizer schema");
    }
    @Override public void onOpen(SQLiteDatabase db){super.onOpen(db);db.execSQL("CREATE INDEX IF NOT EXISTS deletions_scope_state ON deletions(scope,state,created)");db.execSQL("CREATE INDEX IF NOT EXISTS deletions_scope_receipt ON deletions(scope,approval,created)");db.execSQL("CREATE TABLE IF NOT EXISTS library_snapshots(scope TEXT PRIMARY KEY,revision INTEGER NOT NULL,photo_count INTEGER NOT NULL,snapshot_format INTEGER NOT NULL DEFAULT 0)");
        boolean format=false;try(Cursor columns=db.rawQuery("PRAGMA table_info(library_snapshots)",null)){while(columns.moveToNext())if("snapshot_format".equals(columns.getString(columns.getColumnIndexOrThrow("name"))))format=true;}if(!format)db.execSQL("ALTER TABLE library_snapshots ADD COLUMN snapshot_format INTEGER NOT NULL DEFAULT 0");
    }
    public synchronized void remember(String scope,List<AssetSummary> assets)throws Exception{
        remember(scope,assets,-1);
    }
    public synchronized void remember(String scope,List<AssetSummary> assets,long revision)throws Exception{
        SQLiteDatabase db=getWritableDatabase();db.beginTransaction();try{db.delete("library","scope=?",new String[]{scope});
            try(var insert=db.compileStatement("INSERT INTO library(scope,asset_id,summary,snapshot_position) VALUES(?,?,?,?)")){
                int position=0;for(AssetSummary asset:assets){insert.clearBindings();insert.bindString(1,scope);insert.bindString(2,asset.assetId());insert.bindString(3,FavoritePhotoStore.encode(asset).toString());insert.bindLong(4,position++*POSITION_STEP);insert.executeInsert();}
            }
            db.delete("library_snapshots","scope=?",new String[]{scope});
            if(revision>=0){ContentValues snapshot=new ContentValues();snapshot.put("scope",scope);snapshot.put("revision",revision);snapshot.put("photo_count",assets.size());snapshot.put("snapshot_format",2);db.insertOrThrow("library_snapshots",null,snapshot);}
            db.setTransactionSuccessful();
        }finally{db.endTransaction();}
    }
    public synchronized List<AssetSummary> library(String scope){List<AssetSummary> out=new ArrayList<>();try(Cursor rows=getReadableDatabase().rawQuery("SELECT summary FROM library WHERE scope=? ORDER BY snapshot_position ASC, rowid ASC",new String[]{scope})){while(rows.moveToNext())try{out.add(FavoritePhotoStore.decode(new JSONObject(rows.getString(0))));}catch(Exception ignored){}}return out;}
    public synchronized List<String> libraryIds(String scope){List<String> out=new ArrayList<>();try(Cursor rows=getReadableDatabase().rawQuery("SELECT asset_id FROM library WHERE scope=?",new String[]{scope})){while(rows.moveToNext())out.add(rows.getString(0));}return out;}
    public synchronized List<AssetSummary> libraryForIds(String scope,Set<String> wanted){
        List<String> ids=new ArrayList<>(wanted);List<AssetSummary> out=new ArrayList<>();
        for(int from=0;from<ids.size();from+=500){List<String> chunk=ids.subList(from,Math.min(from+500,ids.size()));List<String> args=new ArrayList<>();args.add(scope);args.addAll(chunk);
            String placeholders=String.join(",",Collections.nCopies(chunk.size(),"?"));try(Cursor rows=getReadableDatabase().rawQuery("SELECT summary FROM library WHERE scope=? AND asset_id IN ("+placeholders+")",args.toArray(new String[0]))){while(rows.moveToNext())try{out.add(FavoritePhotoStore.decode(new JSONObject(rows.getString(0))));}catch(Exception ignored){}}
        }return out;
    }
    /** Commit the exact verified base, changed rows, ordering and cursor together. */
    public synchronized boolean applyPatch(String scope,LibraryDelta.Patch patch)throws Exception{
        if(patch.revision()<=patch.baseRevision())return false;
        SQLiteDatabase db=getWritableDatabase();
        db.beginTransaction();
        try{
            ContentValues next=new ContentValues();
            next.put("revision",patch.revision());next.put("photo_count",patch.items().size());
            if(db.update("library_snapshots",next,"scope=? AND revision=? AND snapshot_format=2 AND photo_count=? "+
                    "AND photo_count=(SELECT COUNT(*) FROM library WHERE scope=?)",
                    new String[]{scope,Long.toString(patch.baseRevision()),Integer.toString(patch.baseCount()),scope})!=1)return false;
            int count=patch.baseCount();
            for(String id:patch.touched())count-=db.delete("library","scope=? AND asset_id=?",new String[]{scope,id});
            Map<String,Long> positions=patchPositions(db,scope,patch);
            try(var insert=db.compileStatement("INSERT INTO library(scope,asset_id,summary,snapshot_position) VALUES(?,?,?,?)")){
                insert.bindString(1,scope);
                for(AssetSummary row:patch.live().values()){
                    Long position=positions.get(row.assetId());
                    if(position==null)return false;
                    insert.bindString(2,row.assetId());insert.bindString(3,FavoritePhotoStore.encode(row).toString());
                    insert.bindLong(4,position);insert.executeInsert();count++;
                }
            }
            if(count!=patch.items().size())return false;
            db.setTransactionSuccessful();
            return true;
        }finally{db.endTransaction();}
    }

    private static Map<String,Long> patchPositions(SQLiteDatabase db,String scope,LibraryDelta.Patch patch){
        Map<String,Long> positions=new HashMap<>();
        List<AssetSummary> rows=patch.items();
        try(var find=db.compileStatement("SELECT snapshot_position FROM library WHERE scope=? AND asset_id=?")){
            find.bindString(1,scope);
            for(int start=0;start<rows.size();){
                if(!patch.touched().contains(rows.get(start).assetId())){start++;continue;}
                int end=start+1;
                while(end<rows.size()&&patch.touched().contains(rows.get(end).assetId()))end++;
                long left=0,step=POSITION_STEP;
                if(start>0){find.bindString(2,rows.get(start-1).assetId());left=find.simpleQueryForLong();}
                if(end<rows.size()){
                    find.bindString(2,rows.get(end).assetId());
                    long right=find.simpleQueryForLong();
                    if(start==0)left=right-(end-start+1L)*step;
                    else step=(right-left)/(end-start+1L);
                }
                if(step<1)return spaceDensePositions(db,scope,patch);
                for(int i=start;i<end;i++)positions.put(rows.get(i).assetId(),left+(i-start+1L)*step);
                start=end;
            }
        }
        return positions;
    }

    // Older snapshots may have no integer gap. Renumber only positions, never re-encode their summaries.
    private static Map<String,Long> spaceDensePositions(SQLiteDatabase db,String scope,LibraryDelta.Patch patch){
        Map<String,Long> positions=new HashMap<>();
        try(var update=db.compileStatement("UPDATE library SET snapshot_position=? WHERE scope=? AND asset_id=?")){
            update.bindString(2,scope);
            long position=0;
            for(AssetSummary row:patch.items()){
                if(patch.touched().contains(row.assetId()))positions.put(row.assetId(),position);
                else{update.bindLong(1,position);update.bindString(3,row.assetId());update.executeUpdateDelete();}
                position+=POSITION_STEP;
            }
        }
        return positions;
    }

    /** Only a verified empty delta may move this snapshot without replacing its rows. */
    public synchronized boolean advanceSnapshotRevision(String scope,long expected,long revision){
        if(expected<0||revision<=expected)return false;
        ContentValues values=new ContentValues();values.put("revision",revision);
        return getWritableDatabase().update("library_snapshots",values,
            "scope=? AND revision=? AND snapshot_format=2",new String[]{scope,Long.toString(expected)})==1;
    }
    public synchronized app.nikkisync.mobile.net.LibraryPager.Snapshot snapshot(String scope){
        try(Cursor row=getReadableDatabase().rawQuery("SELECT revision,photo_count,snapshot_format FROM library_snapshots WHERE scope=?",new String[]{scope})){
            if(!row.moveToFirst()||row.getInt(2)!=2)return null;long revision=row.getLong(0),count=row.getLong(1);List<AssetSummary> items=library(scope);
            return revision>=0&&count==items.size()?new app.nikkisync.mobile.net.LibraryPager.Snapshot(items,revision):null;
        }
    }
    public synchronized List<Entry> entries(String scope){return entries(scope,50);}
    public synchronized List<Entry> recentEntries(String scope){return entries(scope,500);}
    private List<Entry> entries(String scope,int history){
        // Keep tombstones in SQLite for replay protection; only hydrate active work,
        // one protocol-sized receipt batch and bounded history for the current screen.
        String query="SELECT id,summary,state,message,approval FROM deletions WHERE scope=? AND ("+ACTIVE+
            " OR id IN (SELECT id FROM deletions WHERE scope=? AND approval='result:pending' ORDER BY created DESC,rowid DESC LIMIT 500)"+
            " OR id IN (SELECT id FROM deletions WHERE scope=? AND NOT ("+ACTIVE+") AND approval<>'result:pending' ORDER BY created DESC,rowid DESC LIMIT "+history+")) ORDER BY created DESC,rowid DESC";
        List<Entry> out=new ArrayList<>();try(Cursor rows=getReadableDatabase().rawQuery(query,new String[]{scope,scope,scope})){while(rows.moveToNext())try{out.add(new Entry(rows.getString(0),FavoritePhotoStore.decode(new JSONObject(rows.getString(1))),rows.getString(2),rows.getString(3),"batch:verified".equals(rows.getString(4))));}catch(Exception ignored){}}return out;
    }
    /** Build once on organizerIo. A restored photo with a newer revision must remain visible. */
    public record Visibility(Set<String> pending,Map<String,Long> recycled,boolean workPending,boolean hasEntries){
        public boolean visible(AssetSummary asset){
            Long revision=recycled.get(asset.assetId());
            return !pending.contains(asset.assetId())&&(revision==null||revision<asset.revision());
        }
    }
    public Visibility visibility(String scope){
        Set<String> pending=new HashSet<>();Map<String,Long> recycled=new HashMap<>();
        List<Entry> entries=recentEntries(scope);boolean cancelling=false;
        for(Entry entry:entries){
            String id=entry.asset().assetId();
            if(entry.pending()||entry.state().equals("executing"))pending.add(id);
            else if(entry.state().equals("recycled"))recycled.merge(id,entry.asset().revision(),Math::max);
            else if(entry.state().equals("cancel_requested"))cancelling=true;
        }
        return new Visibility(Set.copyOf(pending),Map.copyOf(recycled),cancelling||!pending.isEmpty(),!entries.isEmpty());
    }
    public synchronized void enqueue(String scope,List<AssetSummary> photos)throws Exception{
        if(scope.isBlank())throw new IllegalStateException("No paired computer");
        SQLiteDatabase db=getWritableDatabase();db.beginTransaction();try{
        Set<String> seen=new HashSet<>();int count;
        try(Cursor rows=db.rawQuery("SELECT asset_id FROM deletions WHERE scope=? AND "+ACTIVE,new String[]{scope})){
            count=rows.getCount();while(rows.moveToNext())seen.add(rows.getString(0));
        }
        for(AssetSummary asset:photos){
            if(!seen.add(asset.assetId()))continue;
            if(++count>500)throw new IllegalStateException("待处理照片最多 500 张，请先连接电脑处理");
            ContentValues value=new ContentValues();value.put("id",UUID.randomUUID().toString());value.put("scope",scope);value.put("asset_id",asset.assetId());value.put("summary",FavoritePhotoStore.encode(asset).toString());value.put("state","local");value.put("message","仅手机记录 · 等待重连并由电脑确认");value.put("created",System.currentTimeMillis());db.insertOrThrow("deletions",null,value);
        }db.setTransactionSuccessful();}finally{db.endTransaction();}
    }
    public synchronized void cancel(String scope,Collection<String> ids){SQLiteDatabase db=getWritableDatabase();db.beginTransaction();try{for(String id:ids){
        ContentValues values=new ContentValues();values.put("state","cancel_requested");values.put("message","已在手机取消，重连后通知电脑；若电脑已开始处理，请检查回收站");
        db.update("deletions",values,"scope=? AND id=? AND state IN ('local','preparing','pending','confirming','queued','checking')",new String[]{scope,id});
    }db.setTransactionSuccessful();}finally{db.endTransaction();}}
    public synchronized JSONArray outgoing(String scope)throws Exception{
        JSONArray items=new JSONArray();
        String query="SELECT id,summary,state,approval FROM deletions WHERE scope=? AND ("+ACTIVE+" OR approval='result:pending')"+
            " ORDER BY CASE WHEN "+ACTIVE+" THEN 0 ELSE 1 END,created DESC,rowid DESC LIMIT 500";
        try(Cursor rows=getReadableDatabase().rawQuery(query,new String[]{scope})){
            while(rows.moveToNext()){
                AssetSummary asset=FavoritePhotoStore.decode(new JSONObject(rows.getString(1)));
                String state=rows.getString(2),approval=rows.getString(3);
                JSONObject item=new JSONObject().put("id",rows.getString(0)).put("assetId",asset.assetId()).put("revision",asset.revision()).put("cancel",state.equals("cancel_requested")).put("batchVerification",true);
                if(asset.mediaFingerprint()!=null)item.put("mediaFingerprint",asset.mediaFingerprint());
                if(state.equals("confirming"))item.put("approval",approval);
                if(approval.equals("result:pending"))item.put("resultAck",true);
                items.put(item);
            }
        }
        return items;
    }
    public synchronized void acknowledge(String scope,JSONArray results)throws Exception{SQLiteDatabase db=getWritableDatabase();db.beginTransaction();try{
        for(int i=0;i<results.length();i++){JSONObject row=results.getJSONObject(i);String state=row.getString("state");
            if(!Set.of("preparing","pending","confirming","queued","checking","cancelled","recycled","rejected","changed","failed","executing").contains(state))continue;
            ContentValues values=new ContentValues();values.put("state",state);values.put("message",row.optString("message"));
            boolean terminal=Set.of("cancelled","recycled","rejected","changed","failed").contains(state);
            values.put("approval",terminal&&row.has("resultAcknowledged")&&!row.optBoolean("resultAcknowledged")?"result:pending":!terminal&&row.optBoolean("batchVerified")?"batch:verified":row.optString("approval",""));
            String where="scope=? AND id=? AND "+ACTIVE;
            if(!terminal&&!state.equals("executing"))where+=" AND state NOT IN ('cancel_requested','executing')";
            String id=row.getString("id");
            int updated=db.update("deletions",values,where,new String[]{scope,id});
            // A terminal intent can only consume its matching receipt. Late replies cannot reopen it.
            if(updated==0&&terminal&&row.optBoolean("resultAcknowledged")){
                db.execSQL("UPDATE deletions SET approval='' WHERE scope=? AND id=? AND state=? AND approval='result:pending'",new Object[]{scope,id,state});
            }
        }db.setTransactionSuccessful();}finally{db.endTransaction();}}
    /** A new desktop challenge gets one prompt follow-up, not another 15-second polling interval. */
    public static boolean needsFollowUp(JSONArray sent,JSONArray received){
        for(int i=0;i<received.length();i++){JSONObject row=received.optJSONObject(i);if(row!=null&&Set.of("cancelled","recycled","rejected","changed","failed").contains(row.optString("state"))&&row.has("resultAcknowledged")&&!row.optBoolean("resultAcknowledged"))return true;}
        for(int i=0;i<received.length();i++){JSONObject row=received.optJSONObject(i);if(row==null||!"confirming".equals(row.optString("state")))continue;
            String approval=row.optString("approval","");if(approval.isBlank())continue;
            for(int j=0;j<sent.length();j++){JSONObject request=sent.optJSONObject(j);if(request!=null&&row.optString("id").equals(request.optString("id"))&&!request.optBoolean("cancel")&&!approval.equals(request.optString("approval","")))return true;}
        }return false;
    }
}
